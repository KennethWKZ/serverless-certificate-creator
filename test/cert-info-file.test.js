import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import YAML from "yaml";
import CreateCertificatePlugin from "../index.js";

const ARN = "arn:aws:acm:us-east-1:111111111111:certificate/abc";

function plugin(domain, file, write = true) {
  const logs = [];
  const serverless = {
    cli: { log: (m) => logs.push(String(m)), consoleLog: () => {} },
    service: { custom: {} },
    providers: { aws: {} },
    utils: { getVersion: () => "3.0.0" },
  };
  const p = new CreateCertificatePlugin(serverless, {});
  Object.assign(p, { domain, certInfoFileName: file, writeCertInfoToFile: write });
  return { p, logs };
}

describe("certificate info file", () => {
  it("creates missing folders and writes the arn and domains as YAML", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cert-info-"));
    try {
      const file = path.join(dir, "nested", "deeper", "cert-info.yml");
      const domains = ["api.example.com", "*.example.com"];
      plugin(domains, file).p.writeCertificateInfoToFile(ARN);
      assert.deepEqual(YAML.parse(fs.readFileSync(file, "utf8")), { CertificateArn: ARN, Domain: domains });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes nothing when the option is off", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cert-info-"));
    try {
      const file = path.join(dir, "cert-info.yml");
      plugin("api.example.com", file, false).p.writeCertificateInfoToFile(ARN);
      assert.equal(fs.existsSync(file), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
