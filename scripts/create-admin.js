import "dotenv/config";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { prisma } from "../src/db/prisma.js";
import { hashAdminPassword } from "../src/admin-auth.js";

function readHiddenPassword() {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Run this command in an interactive terminal to enter the password securely.");
  }

  return new Promise((resolve, reject) => {
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("Password (minimum 12 characters): ");
    let password = "";

    function finish(error) {
      stdin.removeListener("keypress", onKeypress);
      stdin.setRawMode(false);
      stdout.write("\n");
      if (error) {
        reject(error);
      } else {
        resolve(password);
      }
    }

    function onKeypress(character, key) {
      if (key?.ctrl && key.name === "c") {
        finish(new Error("Admin creation cancelled."));
      } else if (key?.name === "return") {
        finish();
      } else if (key?.name === "backspace") {
        password = password.slice(0, -1);
      } else if (character && !key?.ctrl && !key?.meta) {
        password += character;
      }
    }

    stdin.on("keypress", onKeypress);
  });
}

let exitCode = 0;

try {
  const prompt = createInterface({ input: stdin, output: stdout });
  const name = (await prompt.question("Admin name: ")).trim();
  const email = (await prompt.question("Admin email: ")).trim().toLowerCase();
  prompt.close();

  if (!name || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 191) {
    throw new Error("Enter a valid name and email address.");
  }

  const password = await readHiddenPassword();
  if (password.length < 12) {
    throw new Error("The password must contain at least 12 characters.");
  }

  const existingAdmin = await prisma.adminUser.findUnique({ where: { email } });
  if (existingAdmin) {
    throw new Error("An admin account with that email already exists.");
  }

  const adminRole = await prisma.role.upsert({
    where: { name: "ADMIN" },
    update: {},
    create: { name: "ADMIN", description: "Administrator access to the HSD portal" },
  });

  await prisma.adminUser.create({
    data: {
      name,
      email,
      passwordHash: await hashAdminPassword(password),
      roles: { connect: { id: adminRole.id } },
    },
  });

  stdout.write(`Admin account created for ${email}.\n`);
} catch (error) {
  console.error(error.message);
  exitCode = 1;
} finally {
  await prisma.$disconnect();
}

process.exitCode = exitCode;
