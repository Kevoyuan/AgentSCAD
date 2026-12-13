#!/usr/bin/env bun
import path from "node:path";
import { FileTokenStore, issueToken, revokeToken, describeToken, SCOPES } from "../../src/lib/core/auth";

/**
 * Token administration for the remote MCP surface.
 *
 * Usage (the store file is required; nothing is written to a default location):
 *
 *   bun scripts/auth/tokens.ts issue --store <file> --subject <owner> \
 *       --workspace <dir> --scopes cad:read,cad:render [--label <text>] \
 *       [--expires-in <ms>] [--requests-per-minute <n>] [--max-concurrent <n>] \
 *       [--timeout-ms <ms>] [--max-body-bytes <n>]
 *   bun scripts/auth/tokens.ts list --store <file>
 *   bun scripts/auth/tokens.ts revoke --store <file> --id <token-id>
 *
 * The plaintext token is printed once, at issue time, and is never stored.
 */

function readOption(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

function fail(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(2);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const storeFile = readOption(argv, "--store") ?? process.env.AGENTSCAD_AUTH_STORE;
  if (!storeFile) fail("--store <file> (or AGENTSCAD_AUTH_STORE) is required.");
  const store = new FileTokenStore(path.resolve(storeFile));

  if (command === "issue") {
    const subject = readOption(argv, "--subject");
    const workspace = readOption(argv, "--workspace");
    const scopes = (readOption(argv, "--scopes") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!subject || !workspace || scopes.length === 0) {
      fail("issue needs --subject, --workspace and --scopes. Known scopes: " + SCOPES.join(", "));
    }
    const numeric = (name: string): number | undefined => {
      const raw = readOption(argv, name);
      if (raw === undefined) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value)) fail(name + " must be a number.");
      return value;
    };
    const issued = await issueToken(store, {
      label: readOption(argv, "--label") ?? "remote token",
      subject,
      workspace,
      scopes,
      ...(numeric("--expires-in") === undefined ? {} : { expiresInMs: numeric("--expires-in") }),
      limits: {
        ...(numeric("--requests-per-minute") === undefined ? {} : { requestsPerMinute: numeric("--requests-per-minute")! }),
        ...(numeric("--max-concurrent") === undefined ? {} : { maxConcurrent: numeric("--max-concurrent")! }),
        ...(numeric("--timeout-ms") === undefined ? {} : { timeoutMs: numeric("--timeout-ms")! }),
        ...(numeric("--max-body-bytes") === undefined ? {} : { maxBodyBytes: numeric("--max-body-bytes")! }),
      },
    });
    process.stdout.write(JSON.stringify({ token: issued.token, record: describeToken(issued.record) }, null, 2) + "\n");
    process.stderr.write("Store the token now: it is not recoverable.\n");
    return;
  }

  if (command === "list") {
    const records = (await store.list()).map(describeToken);
    process.stdout.write(JSON.stringify({ tokens: records }, null, 2) + "\n");
    return;
  }

  if (command === "revoke") {
    const id = readOption(argv, "--id");
    if (!id) fail("revoke needs --id <token-id>.");
    const revoked = await revokeToken(store, id);
    process.stdout.write(JSON.stringify({ revoked: describeToken(revoked) }, null, 2) + "\n");
    return;
  }

  fail("Usage: tokens.ts <issue|list|revoke> --store <file> [options]");
}

main().catch((error: unknown) => {
  process.stderr.write("token command failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
