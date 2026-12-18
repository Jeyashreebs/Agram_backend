import "dotenv/config";
import app from "./app.js";
import { prisma } from "./db/prisma.js";

const port = Number(process.env.PORT) || 4000;

async function startServer() {
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    console.error("Failed to connect to the database; the API server was not started:", error);
    try {
      await prisma.$disconnect();
    } catch (disconnectError) {
      console.error("Failed to disconnect from the database after startup failure:", disconnectError);
    }
    process.exitCode = 1;
    return;
  }

  console.log("Connected to the database");
  const server = app.listen(port, () => {
    console.log(`Hemophilia Society API listening on http://localhost:${port}`);
  });

  async function shutdown(signal) {
    console.log(`${signal} received; closing API and database connections`);
    server.close(async (error) => {
      try {
        await prisma.$disconnect();
      } catch (disconnectError) {
        console.error("Failed to disconnect from the database:", disconnectError);
        process.exitCode = 1;
      }

      if (error) {
        console.error("Failed to close the API server:", error);
        process.exitCode = 1;
      }
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

await startServer();
