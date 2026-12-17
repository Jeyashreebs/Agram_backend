import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import {
  createSessionToken,
  hashSessionToken,
  sessionCookieName,
  verifyAdminPassword,
} from "./admin-auth.js";
import { prisma } from "./db/prisma.js";

const app = express();
const frontendUrl = new URL(process.env.FRONTEND_ORIGIN || "http://localhost:5173");
const frontendOrigin = frontendUrl.origin;
const allowedFrontendOrigins = new Set([frontendOrigin]);
if (
  process.env.NODE_ENV !== "production" &&
  ["localhost", "127.0.0.1"].includes(frontendUrl.hostname)
) {
  for (const hostname of ["localhost", "127.0.0.1"]) {
    allowedFrontendOrigins.add(`${frontendUrl.protocol}//${hostname}${frontendUrl.port ? `:${frontendUrl.port}` : ""}`);
  }
}
const sessionDurationMs = 8 * 60 * 60 * 1000;
const sessionCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/api",
  maxAge: sessionDurationMs,
};
const enquiryStatuses = ["NEW", "IN_PROGRESS", "RESOLVED", "SPAM"];
const applicationStatuses = ["PENDING", "APPROVED", "REJECTED"];

app.disable("x-powered-by");
app.use(helmet());
app.use(
  cors({
    origin: [...allowedFrontendOrigins],
    credentials: true,
  }),
);
app.use(express.json({ limit: "100kb" }));
app.use(
  "/api",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: "draft-7",
    legacyHeaders: false,
  }),
);

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many sign-in attempts. Please try again later." },
});

function requireSameOrigin(request, response, next) {
  if (!allowedFrontendOrigins.has(request.get("origin"))) {
    response.status(403).json({ error: "Request origin is not allowed" });
    return;
  }
  next();
}

function readSessionToken(request) {
  const cookie = request.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${sessionCookieName}=`));
  const token = cookie?.slice(sessionCookieName.length + 1);
  return token && /^[a-f0-9]{64}$/i.test(token) ? token : null;
}

async function requireAdmin(request, response, next) {
  const token = readSessionToken(request);
  if (!token) {
    response.status(401).json({ error: "Authentication required" });
    return;
  }

  const tokenHash = hashSessionToken(token);
  const session = await prisma.adminSession.findUnique({
    where: { tokenHash },
    include: {
      admin: {
        select: {
          id: true,
          name: true,
          email: true,
          isActive: true,
          roles: { select: { name: true } },
        },
      },
    },
  });

  if (
    !session ||
    session.expiresAt <= new Date() ||
    !session.admin.isActive ||
    !session.admin.roles.some((role) => role.name === "ADMIN")
  ) {
    if (session) {
      await prisma.adminSession.delete({ where: { id: session.id } });
    }
    response.clearCookie(sessionCookieName, sessionCookieOptions);
    response.status(401).json({ error: "Authentication required" });
    return;
  }

  request.admin = {
    id: session.admin.id,
    name: session.admin.name,
    email: session.admin.email,
  };
  next();
}

app.post("/api/admin/login", adminLoginLimiter, requireSameOrigin, async (request, response) => {
  const email = typeof request.body?.email === "string"
    ? request.body.email.trim().toLowerCase()
    : "";
  const password = typeof request.body?.password === "string" ? request.body.password : "";

  if (!email || email.length > 191 || !password || password.length > 1024) {
    response.status(400).json({ error: "Enter a valid email address and password" });
    return;
  }

  const admin = await prisma.adminUser.findUnique({
    where: { email },
    select: {
      id: true,
      name: true,
      email: true,
      passwordHash: true,
      isActive: true,
      roles: { select: { name: true } },
    },
  });
  const passwordMatches = await verifyAdminPassword(password, admin?.passwordHash);

  if (
    !admin ||
    !admin.isActive ||
    !admin.roles.some((role) => role.name === "ADMIN") ||
    !passwordMatches
  ) {
    response.status(401).json({ error: "Email or password is incorrect" });
    return;
  }

  const token = createSessionToken();
  const now = new Date();
  await prisma.adminSession.deleteMany({ where: { expiresAt: { lte: now } } });
  await prisma.adminSession.create({
    data: {
      tokenHash: hashSessionToken(token),
      adminId: admin.id,
      expiresAt: new Date(now.getTime() + sessionDurationMs),
    },
  });

  response.cookie(sessionCookieName, token, sessionCookieOptions);
  response.json({ admin: { id: admin.id, name: admin.name, email: admin.email } });
});

app.get("/api/admin/session", requireAdmin, (request, response) => {
  response.json({ admin: request.admin });
});

app.post("/api/admin/logout", requireSameOrigin, async (request, response) => {
  const token = readSessionToken(request);
  if (token) {
    await prisma.adminSession.deleteMany({
      where: { tokenHash: hashSessionToken(token) },
    });
  }
  response.clearCookie(sessionCookieName, sessionCookieOptions);
  response.status(204).end();
});

app.get("/api/admin/overview", requireAdmin, async (_request, response) => {
  const [openEnquiries, pendingApplications, activeMembers, recentEnquiries, recentApplications] =
    await Promise.all([
      prisma.contactEnquiry.count({ where: { status: { in: ["NEW", "IN_PROGRESS"] } } }),
      prisma.membershipApplication.count({ where: { status: "PENDING" } }),
      prisma.member.count({ where: { isActive: true } }),
      prisma.contactEnquiry.findMany({
        take: 5,
        orderBy: { createdAt: "desc" },
        select: { id: true, name: true, subject: true, status: true, createdAt: true },
      }),
      prisma.membershipApplication.findMany({
        take: 5,
        orderBy: { createdAt: "desc" },
        select: { id: true, fullName: true, status: true, createdAt: true },
      }),
    ]);

  response.json({
    counts: { openEnquiries, pendingApplications, activeMembers },
    recentEnquiries,
    recentApplications,
  });
});

app.get("/api/admin/enquiries", requireAdmin, async (request, response) => {
  const status = request.query.status;
  if (status && !enquiryStatuses.includes(status)) {
    response.status(400).json({ error: "Invalid enquiry status" });
    return;
  }

  const enquiries = await prisma.contactEnquiry.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
  });
  response.json({ enquiries });
});

app.patch("/api/admin/enquiries/:id", requireSameOrigin, requireAdmin, async (request, response) => {
  const id = Number(request.params.id);
  const { status } = request.body ?? {};

  if (!Number.isSafeInteger(id) || id < 1 || !enquiryStatuses.includes(status)) {
    response.status(400).json({ error: "Invalid enquiry update" });
    return;
  }

  const existingEnquiry = await prisma.contactEnquiry.findUnique({
    where: { id },
    select: { id: true },
  });
  if (!existingEnquiry) {
    response.status(404).json({ error: "Enquiry not found" });
    return;
  }

  const enquiry = await prisma.contactEnquiry.update({
    where: { id },
    data: {
      status,
      resolvedAt: status === "RESOLVED" ? new Date() : null,
    },
  });
  response.json({ enquiry });
});

app.get("/api/admin/membership-applications", requireAdmin, async (request, response) => {
  const status = request.query.status;
  if (status && !applicationStatuses.includes(status)) {
    response.status(400).json({ error: "Invalid application status" });
    return;
  }

  const applications = await prisma.membershipApplication.findMany({
    where: status ? { status } : undefined,
    orderBy: { createdAt: "desc" },
    include: { member: { select: { membershipId: true } } },
  });
  response.json({ applications });
});

app.patch(
  "/api/admin/membership-applications/:id",
  requireSameOrigin,
  requireAdmin,
  async (request, response) => {
    const id = Number(request.params.id);
    const { status } = request.body ?? {};

    if (!Number.isSafeInteger(id) || id < 1 || !["APPROVED", "REJECTED"].includes(status)) {
      response.status(400).json({ error: "Invalid application review" });
      return;
    }

    const result = await prisma.$transaction(async (transaction) => {
      const application = await transaction.membershipApplication.findUnique({ where: { id } });
      if (!application) {
        return { missing: true };
      }
      if (application.status !== "PENDING") {
        return { alreadyReviewed: true };
      }
      if (status === "APPROVED" && !application.consent) {
        return { consentRequired: true };
      }

      let memberId = null;
      if (status === "APPROVED") {
        const member = await transaction.member.create({
          data: {
            membershipId: `HSD-${application.createdAt.getUTCFullYear()}-${String(application.id).padStart(6, "0")}`,
            fullName: application.fullName,
            email: application.email,
            phone: application.phone,
          },
        });
        memberId = member.id;
      }

      const updatedApplication = await transaction.membershipApplication.update({
        where: { id },
        data: { status, reviewedAt: new Date(), memberId },
        include: { member: { select: { membershipId: true } } },
      });
      return { application: updatedApplication };
    });

    if (result.missing) {
      response.status(404).json({ error: "Membership application not found" });
      return;
    }
    if (result.alreadyReviewed) {
      response.status(409).json({ error: "This application has already been reviewed" });
      return;
    }
    if (result.consentRequired) {
      response.status(409).json({ error: "Applicant consent is required before approval" });
      return;
    }

    response.json({ application: result.application });
  },
);

app.get("/api/health", async (_request, response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    response.json({
      status: "ok",
      database: "connected",
      service: "hemophilia-society-dindigul-api",
    });
  } catch (error) {
    console.error("Database health check failed:", error);
    response.status(503).json({
      status: "unavailable",
      database: "disconnected",
      service: "hemophilia-society-dindigul-api",
    });
  }
});

app.post("/api/enquiries", async (request, response) => {
  const { name, email, phone, subject, message } = request.body ?? {};
  const trimmedName = typeof name === "string" ? name.trim() : "";
  const trimmedEmail = typeof email === "string" ? email.trim() : "";
  const trimmedPhone = typeof phone === "string" ? phone.trim() : "";
  const trimmedSubject = typeof subject === "string" ? subject.trim() : "";
  const trimmedMessage = typeof message === "string" ? message.trim() : "";

  if (
    !trimmedName ||
    trimmedName.length > 160 ||
    !trimmedEmail ||
    trimmedEmail.length > 191 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail) ||
    trimmedPhone.length > 30 ||
    trimmedSubject.length > 200 ||
    !trimmedMessage ||
    trimmedMessage.length > 10000
  ) {
    response.status(400).json({ error: "Please provide valid enquiry details" });
    return;
  }

  await prisma.contactEnquiry.create({
    data: {
      name: trimmedName,
      email: trimmedEmail,
      phone: trimmedPhone || null,
      subject: trimmedSubject || null,
      message: trimmedMessage,
    },
  });

  response.status(201).json({ message: "Enquiry submitted successfully" });
});

app.use("/api", (_request, response) => {
  response.status(404).json({ error: "API route not found" });
});

app.use((error, _request, response, _next) => {
  console.error(error);
  response.status(500).json({ error: "An unexpected server error occurred" });
});

export default app;
