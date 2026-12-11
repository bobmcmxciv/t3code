import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEnvironments } from "./config";

describe("loadEnvironments", () => {
  test("loads environments from dataDir/environments.json and applies T3_<ID>_URL override", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "companion-config-test-"));
    const prevOverride = process.env.T3_ALICE_LAPTOP_URL;
    try {
      fs.writeFileSync(
        path.join(tmp, "environments.json"),
        JSON.stringify({
          environments: [
            {
              id: "primary",
              label: "Primary Host",
              host: "DEV-HOST-01",
              upstreamUrl: "http://127.0.0.1:13773",
              ownerRole: "admin",
            },
            {
              id: "alice-laptop",
              label: "Alice Laptop",
              host: "ALICE-LAPTOP",
              upstreamUrl: "http://127.0.0.1:13780",
              ownerRole: "user",
              assignedUsername: "alice",
              adminPairable: true,
            },
          ],
        }),
        "utf8",
      );
      process.env.T3_ALICE_LAPTOP_URL = "http://127.0.0.1:19999";

      const envs = loadEnvironments(tmp);
      expect(envs).toHaveLength(2);
      expect(envs[0]).toMatchObject({
        id: "primary",
        host: "DEV-HOST-01",
        upstreamUrl: "http://127.0.0.1:13773",
        ownerRole: "admin",
      });
      expect(envs[1]).toMatchObject({
        id: "alice-laptop",
        host: "ALICE-LAPTOP",
        upstreamUrl: "http://127.0.0.1:19999",
        ownerRole: "user",
        assignedUsername: "alice",
        adminPairable: true,
      });
    } finally {
      if (prevOverride === undefined) delete process.env.T3_ALICE_LAPTOP_URL;
      else process.env.T3_ALICE_LAPTOP_URL = prevOverride;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("falls back to a single generic primary environment when no environments.json exists", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "companion-config-empty-"));
    const prevEnvFile = process.env.COMPANION_ENVIRONMENTS_FILE;
    try {
      delete process.env.COMPANION_ENVIRONMENTS_FILE;
      const envs = loadEnvironments(tmp);
      expect(envs).toHaveLength(1);
      expect(envs[0]?.id).toBe("primary");
      expect(envs[0]?.ownerRole).toBe("admin");
    } finally {
      if (prevEnvFile !== undefined) process.env.COMPANION_ENVIRONMENTS_FILE = prevEnvFile;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
