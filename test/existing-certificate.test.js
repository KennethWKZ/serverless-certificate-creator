import assert from "node:assert/strict";
import { describe, it } from "node:test";
import CreateCertificatePlugin from "../index.js";

const DOMAIN = "orbit.example.com";
const arn = (n) => `arn:aws:acm:us-east-1:111111111111:certificate/${n}`;
const cert = (n, Status, NotAfter, DomainName = DOMAIN) => ({
  CertificateArn: arn(n),
  DomainName,
  Status,
  NotAfter: NotAfter && new Date(NotAfter),
});

function build(summaries, options = {}) {
  const logs = [];
  const serverless = {
    cli: { log: (m) => logs.push(m), consoleLog: (m) => logs.push(m) },
    service: { custom: { customCertificate: { certificateName: DOMAIN } } },
    providers: { aws: {} },
  };
  const plugin = new CreateCertificatePlugin(serverless, {});
  plugin.domain = DOMAIN;
  plugin.failOnMultiple = options.failOnMultiple === true;
  plugin.acm = {
    send: async () => ({ CertificateSummaryList: summaries }),
  };
  return { plugin, logs };
}

describe("getExistingCertificate", () => {
  it("returns undefined when nothing matches", async () => {
    const t = build([]);
    assert.equal(await t.plugin.getExistingCertificate(), undefined);
  });

  it("returns a single ISSUED certificate without warning", async () => {
    const t = build([cert(1, "ISSUED", "2027-01-01")]);
    assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(1));
    assert.equal(t.logs.length, 0);
  });

  it("ignores a lone PENDING_VALIDATION certificate", async () => {
    const t = build([cert(1, "PENDING_VALIDATION")]);
    assert.equal(await t.plugin.getExistingCertificate(), undefined);
  });

  it("getExistingOrPendingCertificate still returns the pending one", async () => {
    const t = build([cert(1, "PENDING_VALIDATION"), cert(2, "FAILED")]);
    assert.equal(
      (await t.plugin.getExistingOrPendingCertificate()).CertificateArn,
      arn(1)
    );
  });

  it("prefers ISSUED over PENDING_VALIDATION in the create lookup", async () => {
    const t = build([cert(1, "PENDING_VALIDATION"), cert(2, "ISSUED", "2027-01-01")]);
    assert.equal(
      (await t.plugin.getExistingOrPendingCertificate()).CertificateArn,
      arn(2)
    );
  });

  it("picks the latest NotAfter of two ISSUED and warns with both ARNs", async () => {
    const t = build([
      cert(1, "ISSUED", "2027-01-01"),
      cert(2, "ISSUED", "2028-01-01"),
    ]);
    assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(2));
    assert.equal(t.logs.length, 1);
    assert.match(t.logs[0], new RegExp(arn(1)));
    assert.match(t.logs[0], new RegExp(arn(2)));
    assert.match(t.logs[0], /Using the latest expiring/);
  });

  for (const reversed of [false, true]) {
    it(`breaks an equal NotAfter by newest NotBefore (reversed=${reversed})`, async () => {
      const old = { ...cert(1, "ISSUED", "2027-05-27"), NotBefore: new Date("2026-11-24"), ImportedAt: new Date("2026-11-25") };
      const fresh = { ...cert(2, "ISSUED", "2027-05-27"), NotBefore: new Date("2026-12-16"), ImportedAt: new Date("2026-12-16") };
      const t = build(reversed ? [fresh, old] : [old, fresh]);
      assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(2));
      assert.match(t.logs[0], /latest expiring, then newest/);
    });
  }

  for (const reversed of [false, true]) {
    it(`falls back to ImportedAt when NotAfter and NotBefore tie (reversed=${reversed})`, async () => {
      const a = { ...cert(1, "ISSUED", "2027-05-27"), NotBefore: new Date("2026-12-16"), ImportedAt: new Date("2026-12-16T01:00:00Z") };
      const b = { ...cert(2, "ISSUED", "2027-05-27"), NotBefore: new Date("2026-12-16"), ImportedAt: new Date("2026-12-16T09:00:00Z") };
      const t = build(reversed ? [b, a] : [a, b]);
      assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(2));
    });
  }

  it("prefers ISSUED over EXPIRED even when EXPIRED is listed first", async () => {
    const t = build([
      cert(1, "EXPIRED", "2030-01-01"),
      cert(2, "ISSUED", "2027-01-01"),
    ]);
    assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(2));
    assert.equal(t.logs.length, 0);
  });

  it("throws with every ARN when failOnMultiple is set", async () => {
    const t = build(
      [cert(1, "ISSUED", "2027-01-01"), cert(2, "ISSUED", "2028-01-01")],
      { failOnMultiple: true }
    );
    await assert.rejects(t.plugin.getExistingCertificate(), (e) => {
      assert.ok(e.message.includes(arn(1)) && e.message.includes(arn(2)));
      return true;
    });
  });

  it("does not throw with failOnMultiple when only one is ISSUED", async () => {
    const t = build(
      [cert(1, "ISSUED", "2027-01-01"), cert(2, "EXPIRED", "2026-01-01")],
      { failOnMultiple: true }
    );
    assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(1));
  });

  it("ignores other domains", async () => {
    const t = build([
      cert(1, "ISSUED", "2030-01-01", "other.example.com"),
      cert(2, "ISSUED", "2027-01-01"),
    ]);
    assert.equal((await t.plugin.getExistingCertificate()).CertificateArn, arn(2));
    assert.equal(t.logs.length, 0);
  });

  it("resolves the domain given to the variable resolver", async () => {
    const t = build([cert(1, "ISSUED", "2027-01-01", "other.example.com")]);
    t.plugin.initialized = true;
    t.plugin.enabled = true;
    const r = await t.plugin.getCertificateProperty({
      address: "CertificateArn",
      params: ["other.example.com"],
    });
    assert.equal(r.value, arn(1));
  });
});
