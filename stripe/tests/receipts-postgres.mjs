import { SQL } from "bun";
import assert from "node:assert/strict";
import { createBunSqlWalletClient } from "@absolutejs/wallet";
import {
  createPostgresStripeWalletReceipts,
  stripeWalletReceiptSchemaSql,
} from "../dist/index.js";
const password = crypto.randomUUID();
function docker(...args) {
  const result = Bun.spawnSync(["docker", ...args], {
    env: { ...process.env, POSTGRES_PASSWORD: password },
  });
  assert.equal(result.exitCode, 0, result.stderr.toString().slice(-250));
  return result.stdout.toString().trim();
}
const cid = docker(
  "run",
  "--rm",
  "-d",
  "--memory=320m",
  "--cpus=0.75",
  "--pids-limit=90",
  "-p",
  "127.0.0.1::5432",
  "-e",
  "POSTGRES_PASSWORD",
  "--tmpfs",
  "/var/lib/postgresql/data:rw,size=150m",
  "postgres:17-alpine",
);
try {
  const port = docker("port", cid, "5432/tcp").split(":")[1];
  for (let i = 0; i < 40; i++) {
    try {
      docker("exec", cid, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      break;
    } catch {
      await Bun.sleep(500);
    }
  }
  const sql = new SQL(
    "postgres://postgres:" + password + "@127.0.0.1:" + port + "/postgres",
  );
  try {
    await sql.unsafe(stripeWalletReceiptSchemaSql()).simple();
    const connect = () =>
      createPostgresStripeWalletReceipts(createBunSqlWalletClient(sql));
    const receipts = connect();
    assert.equal(await receipts.read("endpoint", "event"), null);
    await Promise.all(
      [receipts, connect()].map((store) =>
        store.record("endpoint", "event", "proof"),
      ),
    );
    await assert.rejects(
      receipts.record("endpoint", "event", "wrong"),
      /Conflicting/,
    );
    assert.equal(await connect().read("endpoint", "event"), "proof");
    assert.equal(await receipts.read("other", "event"), null);
    console.log("Postgres duplicate, conflict and endpoint isolation passed");
  } finally {
    await sql.close();
  }
} finally {
  docker("stop", "-t", "2", cid);
}
