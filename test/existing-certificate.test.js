import assert from "node:assert/strict";
import { describe, it } from "node:test";
import CreateCertificatePlugin from "../index.js";

const DOMAIN = "orbit.example.com";
const arn = (n) => `arn:aws:acm:us-east-1:111111111111:certificate/${n}`;
const d = (v) => (v ? new Date(v) : undefined);
const cert = (n, Status, extra = {}, DomainName = DOMAIN) => ({
  CertificateArn: arn(n),
  DomainName,
  Status,
  Type: "AMAZON_ISSUED",
  ...Object.fromEntries(
    Object.entries(extra).map(([k, v]) => [k, /(At|Before|After)$/.test(k) ? d(v) : v])
  ),
});
const record = { Name: "_abc.orbit.example.com.", Type: "CNAME", Value: "_def.acm-validations.aws." };
const describeResult = (n) => ({
  Certificate: {
    CertificateArn: arn(n),
    DomainValidationOptions: [
      { DomainName: DOMAIN, ResourceRecord: record, ValidationStatus: "SUCCESS" },
    ],
  },
});

function build(summaries, { config = {}, pages, records = [], utils, version = "3.0.0", describe, r53list, requestOk = false, waitStub = false } = {}) {
  const logs = [];
  const out = [];
  const calls = [];
  const serverless = {
    cli: { log: (m) => logs.push(String(m)), consoleLog: (m) => out.push(String(m)) },
    service: {
      custom: {
        customCertificate: {
          certificateName: DOMAIN,
          hostedZoneIds: ["Z1"],
          ...config,
        },
      },
    },
    providers: { aws: {} },
    utils: { getVersion: () => version },
  };
  const plugin = new CreateCertificatePlugin(serverless, {}, utils);
  const listPages = pages || [summaries];
  const acm = async (cmd) => {
    const name = cmd.constructor.name;
    calls.push({ name, input: cmd.input });
    if (name === "ListCertificatesCommand") {
      assert.ok(cmd.input.Includes.keyTypes.includes("EC_prime256v1"));
      const i = cmd.input.NextToken ? Number(cmd.input.NextToken) : 0;
      return {
        CertificateSummaryList: listPages[i],
        NextToken: i + 1 < listPages.length ? String(i + 1) : undefined,
      };
    }
    if (name === "DescribeCertificateCommand") {
      return describe
        ? describe(cmd)
        : describeResult(cmd.input.CertificateArn.split("/")[1]);
    }
    if (name === "RequestCertificateCommand") {
      if (requestOk) {
        return { CertificateArn: arn(99) };
      }
      throw new Error("REQUEST_CERTIFICATE_CALLED");
    }
    return {};
  };
  const route53 = async (cmd) => {
    const name = cmd.constructor.name;
    calls.push({ name, input: cmd.input });
    if (name === "ListHostedZonesCommand") {
      return { HostedZones: [{ Id: "/hostedzone/Z1", Name: "example.com." }] };
    }
    if (name === "ListResourceRecordSetsCommand") {
      if (r53list) {
        return r53list(cmd);
      }
      const norm = (n) => n.toLowerCase().replace(/\.$/, "");
      const start = cmd.input.StartRecordName ? norm(cmd.input.StartRecordName) : "";
      const rest = records
        .filter((r) => norm(r.Name) >= start)
        .sort((a, b) => norm(a.Name).localeCompare(norm(b.Name)));
      const max = Number(cmd.input.MaxItems || 100);
      return { ResourceRecordSets: rest.slice(0, max), IsTruncated: rest.length > max };
    }
    return {};
  };
  plugin.init = async () => {
    await plugin.initializeVariables();
    plugin.acm = { send: acm };
    plugin.route53 = { send: route53 };
    plugin.delay = async (ms) => {
      calls.push({ name: "delay", input: ms });
    };
    if (waitStub) {
      plugin.waitUntilCertificateIsValidated = async (arn, opts) => {
        calls.push({ name: "wait", input: { arn, ...opts } });
      };
    }
    return plugin;
  };
  const names = () => calls.map((c) => c.name);
  return { plugin, logs, out, calls, names };
}

const ready = async (summaries, opts) => {
  const t = build(summaries, opts);
  await t.plugin.init();
  return t;
};
const arnOf = async (t, domain = DOMAIN) =>
  (await t.plugin.getExistingCertificate(domain))?.CertificateArn;

describe("selection", () => {
  it("returns undefined when nothing matches", async () => {
    const t = await ready([]);
    assert.equal(await arnOf(t), undefined);
  });

  it("returns a single ISSUED certificate without warning", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })]);
    assert.equal(await arnOf(t), arn(1));
    assert.equal(t.logs.length, 0);
  });

  it("ignores a lone PENDING_VALIDATION certificate for the resolver lookup", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    assert.equal(await arnOf(t), undefined);
  });

  it("ignores other domains", async () => {
    const t = await ready([
      cert(1, "ISSUED", { NotBefore: "2030-01-01" }, "other.example.com"),
      cert(2, "ISSUED", { NotBefore: "2026-01-01" }),
    ]);
    assert.equal(await arnOf(t), arn(2));
    assert.equal(t.logs.length, 0);
  });

  it("prefers ISSUED over EXPIRED even when EXPIRED is listed first", async () => {
    const t = await ready([
      cert(1, "EXPIRED", { NotBefore: "2030-01-01", NotAfter: "2031-01-01" }),
      cert(2, "ISSUED", { NotBefore: "2026-01-01" }),
    ]);
    assert.equal(await arnOf(t), arn(2));
    assert.equal(t.logs.length, 0);
  });

  const cases = {
    "H1: a reissue that expires earlier than the original wins": [
      cert(1, "ISSUED", { NotBefore: "2027-04-01", NotAfter: "2027-10-01" }),
      cert(2, "ISSUED", { NotBefore: "2027-05-01", NotAfter: "2027-08-09" }),
      arn(2),
    ],
    "orbit: equal NotAfter, newer NotBefore wins": [
      cert(1, "ISSUED", { NotBefore: "2026-11-24", NotAfter: "2027-05-27", ImportedAt: "2026-11-25" }),
      cert(2, "ISSUED", { NotBefore: "2026-12-16", NotAfter: "2027-05-27", ImportedAt: "2026-12-16" }),
      arn(2),
    ],
    "Amazon-issued: equal NotBefore, later IssuedAt wins": [
      cert(1, "ISSUED", { NotBefore: "2026-12-16", NotAfter: "2027-05-27", IssuedAt: "2026-12-16T01:00:00Z" }),
      cert(2, "ISSUED", { NotBefore: "2026-12-16", NotAfter: "2027-01-27", IssuedAt: "2026-12-16T09:00:00Z" }),
      arn(2),
    ],
    "equal NotBefore and added time: later NotAfter wins": [
      cert(1, "ISSUED", { NotBefore: "2026-12-16", NotAfter: "2027-01-01" }),
      cert(2, "ISSUED", { NotBefore: "2026-12-16", NotAfter: "2027-02-01" }),
      arn(2),
    ],
    "full tie is decided by ARN": [
      cert(2, "ISSUED", { NotBefore: "2026-12-16" }),
      cert(1, "ISSUED", { NotBefore: "2026-12-16" }),
      arn(1),
    ],
  };
  for (const [name, [x, y, expected]] of Object.entries(cases)) {
    for (const order of ["as listed", "reversed"]) {
      it(`${name} (${order})`, async () => {
        const t = await ready(order === "reversed" ? [y, x] : [x, y]);
        assert.equal(await arnOf(t), expected);
        assert.equal(t.logs.length, 1);
        assert.match(t.logs[0], new RegExp(arn(1)));
        assert.match(t.logs[0], new RegExp(arn(2)));
        assert.match(t.logs[0], /newest/);
      });
    }
  }

  it("the old-style lookup ranks two PENDING certificates by newest CreatedAt, either order", async () => {
    for (const list of [
      [cert(1, "PENDING_VALIDATION", { CreatedAt: "2026-12-01" }), cert(2, "PENDING_VALIDATION", { CreatedAt: "2026-12-10" })],
      [cert(2, "PENDING_VALIDATION", { CreatedAt: "2026-12-10" }), cert(1, "PENDING_VALIDATION", { CreatedAt: "2026-12-01" })],
    ]) {
      const t = await ready(list);
      assert.equal((await t.plugin.getExistingOrPendingCertificate(DOMAIN)).CertificateArn, arn(2));
    }
  });

  it("issued-or-pending prefers ISSUED over PENDING", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION"), cert(2, "ISSUED", { NotBefore: "2026-01-01" })]);
    assert.equal((await t.plugin.getExistingOrPendingCertificate(DOMAIN)).CertificateArn, arn(2));
  });

  it("follows pagination across two pages", async () => {
    const t = await ready(null, {
      pages: [[cert(1, "ISSUED", { NotBefore: "2026-01-01" })], [cert(2, "ISSUED", { NotBefore: "2026-06-01" })]],
    });
    assert.equal(await arnOf(t), arn(2));
    assert.equal(t.names().filter((n) => n === "ListCertificatesCommand").length, 2);
  });
});

describe("failOnMultiple parsing (M5)", () => {
  const multi = [cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "ISSUED", { NotBefore: "2026-06-01" })];
  for (const value of [true, "true"]) {
    it(`throws with every ARN for ${JSON.stringify(value)}`, async () => {
      const t = await ready(multi, { config: { failOnMultiple: value } });
      await assert.rejects(arnOf(t), (e) => {
        assert.ok(e.message.includes(arn(1)) && e.message.includes(arn(2)));
        return true;
      });
    });
  }
  for (const value of [false, "false", undefined]) {
    it(`warns and picks one for ${JSON.stringify(value)}`, async () => {
      const t = await ready(multi, { config: { failOnMultiple: value } });
      assert.equal(await arnOf(t), arn(2));
    });
  }
  it("throws on an ambiguous value", async () => {
    const t = build(multi, { config: { failOnMultiple: "yes" } });
    await assert.rejects(t.plugin.initializeVariables(), /failOnMultiple must be true or false, got 'yes'/);
  });
  it("does not throw with one ISSUED and failOnMultiple set", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "EXPIRED")], { config: { failOnMultiple: true } });
    assert.equal(await arnOf(t), arn(1));
  });
  it("keeps the enabled parsing message", () => {
    const t = build([], { config: { enabled: "maybe" } });
    assert.throws(() => t.plugin.evaluateEnabled(), /Ambiguous enablement boolean: 'maybe'/);
  });
});

describe("warnings go through the plugin logger", () => {
  const multi = [cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "ISSUED", { NotBefore: "2026-06-01" })];
  it("uses log.warning when the plugin was given utils", async () => {
    const warnings = [];
    const t = await ready(multi, { utils: { log: { warning: (m) => warnings.push(m) } } });
    await arnOf(t);
    assert.equal(warnings.length, 1);
    assert.equal(t.logs.length, 0);
  });
  it("falls back to serverless.cli.log", async () => {
    const t = await ready(multi);
    await arnOf(t);
    assert.equal(t.logs.length, 1);
  });
});

describe("resolvers", () => {
  const multi = [cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "ISSUED", { NotBefore: "2026-06-01" })];

  it("new-style resolver uses the requested domain", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" }, "other.example.com")]);
    const r = await t.plugin.getCertificateProperty({ address: "CertificateArn", params: ["other.example.com"] });
    assert.equal(r.value, arn(1));
  });

  it("old-style resolver returns the newest certificate", async () => {
    const t = await ready(multi);
    assert.equal(await t.plugin.getCertificatePropertyOld(`certificate:${DOMAIN}.CertificateArn`), arn(2));
  });

  it("returns null or empty for a missing domain, never the configured certificate (L2)", async () => {
    const t = await ready(multi);
    assert.deepEqual(await t.plugin.getCertificateProperty({ address: "CertificateArn", params: [] }), { value: null });
    assert.equal(await t.plugin.getCertificatePropertyOld("certificate:.CertificateArn"), "");
    assert.equal(t.calls.length, 0);
  });

  it("lists once and warns once per domain for repeated lookups (L5)", async () => {
    const t = await ready(multi);
    for (const address of ["CertificateArn", "Status", "DomainName"]) {
      await t.plugin.getCertificateProperty({ address, params: [DOMAIN] });
    }
    assert.equal(t.names().filter((n) => n === "ListCertificatesCommand").length, 1);
    assert.equal(t.logs.filter((l) => l.includes("WARNING")).length, 1);
  });

  it("gives failOnMultiple its own error message", async () => {
    const t = await ready(multi, { config: { failOnMultiple: true } });
    await assert.rejects(t.plugin.getCertificateProperty({ address: "CertificateArn", params: [DOMAIN] }), /failOnMultiple/);
    assert.ok(t.logs.some((l) => l.includes("more than one ISSUED certificate matches")));
    assert.ok(!t.logs.some((l) => l.includes("attempting to create")));
  });
});

describe("certificateSummary", () => {
  it("does not throw with failOnMultiple and prints the ARNs as a warning (M1)", async () => {
    const t = await ready(
      [cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "ISSUED", { NotBefore: "2026-06-01" })],
      { config: { failOnMultiple: true } }
    );
    assert.equal(await t.plugin.certificateSummary(), true);
    const text = t.out.join("\n");
    assert.ok(text.includes(arn(1)) && text.includes(arn(2)));
  });

  it("shows the status of a pending certificate instead of 'No certificate found' (L3)", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    await t.plugin.certificateSummary();
    const text = t.out.join("\n");
    assert.ok(text.includes(arn(1)) && text.includes("PENDING_VALIDATION"));
    assert.ok(!text.includes("No certificate found"));
  });

  it("says so when nothing matches", async () => {
    const t = await ready([]);
    await t.plugin.certificateSummary();
    assert.ok(t.out.join("\n").includes("No certificate found"));
  });
});

describe("createCertificate", () => {
  it("does not request a duplicate while one is PENDING_VALIDATION", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("RequestCertificateCommand"));
  });

  it("requests a new certificate when only an EXPIRED one exists", async () => {
    const t = await ready([cert(1, "EXPIRED")]);
    await assert.rejects(t.plugin.createCertificate(), /REQUEST_CERTIFICATE_CALLED/);
    assert.ok(t.names().includes("RequestCertificateCommand"));
  });

  it("treats an identical existing validation record as success (M4)", async () => {
    const t = await ready([], {
      records: [{ Name: "_abc.orbit.example.com.", Type: "CNAME", ResourceRecords: [{ Value: "_def.acm-validations.aws." }] }],
    });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("creates the validation record when none exists", async () => {
    const t = await ready([]);
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    const change = t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand");
    assert.equal(change.input.ChangeBatch.Changes[0].Action, "CREATE");
  });

  it("still sends CREATE when the existing record has another value", async () => {
    const t = await ready([], {
      records: [{ Name: "_abc.orbit.example.com.", Type: "CNAME", ResourceRecords: [{ Value: "other.example." }] }],
    });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("uses UPSERT without listing records when rewriteRecords is set", async () => {
    const t = await ready([], { config: { rewriteRecords: true } });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(!t.names().includes("ListResourceRecordSetsCommand"));
    assert.equal(t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand").input.ChangeBatch.Changes[0].Action, "UPSERT");
  });
});

describe("deleteCertificate", () => {
  const dnsRecords = [{ Name: record.Name, Type: "CNAME", ResourceRecords: [{ Value: record.Value }] }];

  it("refuses when two ISSUED certificates match, whatever failOnMultiple says (M2)", async () => {
    for (const failOnMultiple of [false, true]) {
      const t = await ready(
        [cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "ISSUED", { NotBefore: "2026-06-01" })],
        { config: { failOnMultiple }, records: dnsRecords }
      );
      await assert.rejects(t.plugin.deleteCertificate(), (e) => {
        assert.ok(e.message.includes(arn(1)) && e.message.includes(arn(2)));
        return true;
      });
      assert.ok(!t.names().includes("DeleteCertificateCommand"));
      assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
    }
  });

  it("removes the one live certificate and logs the dead ones left in place (L-a)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "EXPIRED"), cert(3, "FAILED")], { records: dnsRecords });
    await t.plugin.deleteCertificate();
    const del = t.calls.find((c) => c.name === "DeleteCertificateCommand");
    assert.equal(del.input.CertificateArn, arn(1));
    assert.ok(t.logs.some((l) => l.includes("leaving other certificates") && l.includes(arn(2)) && l.includes(arn(3))));
  });

  it("still refuses on two dead certificates and no live one", async () => {
    const t = await ready([cert(1, "EXPIRED"), cert(2, "FAILED")]);
    await assert.rejects(t.plugin.deleteCertificate(), /refusing to remove/);
    assert.ok(!t.names().includes("DeleteCertificateCommand"));
  });

  it("refuses an ISSUED plus a PENDING_VALIDATION certificate (two live)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" }), cert(2, "PENDING_VALIDATION")]);
    await assert.rejects(t.plugin.deleteCertificate(), /2 live certificates/);
  });

  it("deletes the certificate first, then the validation DNS records (M2)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { records: dnsRecords });
    await t.plugin.deleteCertificate();
    const order = t.names();
    assert.ok(order.indexOf("DeleteCertificateCommand") < order.indexOf("ChangeResourceRecordSetsCommand"));
    assert.equal(t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand").input.ChangeBatch.Changes[0].Action, "DELETE");
  });

  it("keeps the DNS records when DeleteCertificate fails", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { records: dnsRecords });
    const send = t.plugin.acm.send;
    t.plugin.acm.send = async (cmd) => {
      if (cmd.constructor.name === "DeleteCertificateCommand") {
        throw new Error("ResourceInUse");
      }
      return send(cmd);
    };
    await assert.rejects(t.plugin.deleteCertificate(), /ResourceInUse/);
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  for (const status of ["FAILED", "VALIDATION_TIMED_OUT", "EXPIRED", "INACTIVE", "REVOKED", "PENDING_VALIDATION"]) {
    it(`cleans up a lone ${status} certificate (M3)`, async () => {
      const t = await ready([cert(1, status)], { records: dnsRecords });
      await t.plugin.deleteCertificate();
      assert.ok(t.names().includes("DeleteCertificateCommand"));
    });
  }

  it("skips when nothing matches", async () => {
    const t = await ready([]);
    await t.plugin.deleteCertificate();
    assert.ok(!t.names().includes("DeleteCertificateCommand"));
    assert.ok(t.logs.some((l) => l.includes("does not exist")));
  });
});

const imported = (n, Status = "ISSUED") => ({ ...cert(n, Status, { NotBefore: "2026-01-01" }), Type: "IMPORTED" });

describe("imported certificates (R1)", () => {
  for (const status of ["ISSUED", "EXPIRED"]) {
    it(`remove-cert refuses a lone ${status} imported certificate before any ACM or Route 53 call`, async () => {
      const t = await ready([imported(1, status)], {
        describe: (cmd) => ({ Certificate: { CertificateArn: cmd.input.CertificateArn, Type: "IMPORTED" } }),
      });
      await assert.rejects(t.plugin.deleteCertificate(), (e) => {
        assert.ok(e.message.includes(arn(1)) && e.message.includes("IMPORTED"));
        return true;
      });
      assert.deepEqual(t.names().filter((n) => n !== "ListCertificatesCommand"), []);
    });
  }

  it("the DNS steps tolerate a certificate without DomainValidationOptions", async () => {
    const t = await ready([]);
    const bare = { Certificate: { CertificateArn: arn(1), Type: "IMPORTED" } };
    await t.plugin.createRecordSetForDnsValidation(bare);
    await t.plugin.deleteRecordSetForDnsValidation(bare);
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });
});

describe("validation record lookup (L-c, R2)", () => {
  const other = { Name: "_zzz.orbit.example.com.", Type: "CNAME", ResourceRecords: [{ Value: "zzz." }] };
  const same = { Name: record.Name, Type: "CNAME", TTL: 60, ResourceRecords: [{ Value: record.Value }] };

  it("looks up one record by name and type, not the whole zone", async () => {
    const t = await ready([]);
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    const list = t.calls.find((c) => c.name === "ListResourceRecordSetsCommand");
    assert.equal(list.input.StartRecordName, record.Name);
    assert.equal(list.input.StartRecordType, "CNAME");
    assert.equal(list.input.MaxItems, 1);
    assert.equal(t.names().filter((n) => n === "ListResourceRecordSetsCommand").length, 1);
  });

  it("compares the returned record's name: a different next record does not count as found", async () => {
    const t = await ready([], { records: [other] });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("finds the record even when the zone is truncated and the match differs in case and trailing dot", async () => {
    const t = await ready([], {
      r53list: async () => ({
        ResourceRecordSets: [{ Name: record.Name.toUpperCase().replace(/\.$/, ""), Type: "CNAME", ResourceRecords: [{ Value: record.Value.toUpperCase() }] }],
        IsTruncated: true,
        NextRecordName: "zzz",
        NextRecordType: "A",
      }),
    });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("falls back to a plain CREATE with a warning when the lookup is denied (R2a)", async () => {
    const t = await ready([], {
      r53list: async () => {
        throw new Error("AccessDenied: route53:ListResourceRecordSets");
      },
    });
    await t.plugin.createRecordSetForDnsValidation(describeResult(1));
    const change = t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand");
    assert.equal(change.input.ChangeBatch.Changes[0].Action, "CREATE");
    assert.ok(t.logs.some((l) => l.includes("could not look up record") && l.includes("AccessDenied")));
  });

  it("delete: a denied lookup is an error after the certificate is gone, and the record is logged (L-b)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], {
      r53list: async () => {
        throw new Error("AccessDenied");
      },
    });
    await assert.rejects(t.plugin.deleteCertificate(), /AccessDenied/);
    assert.ok(t.names().includes("DeleteCertificateCommand"));
    assert.ok(t.logs.some((l) => l.includes("remove them by hand") && l.includes(record.Name) && l.includes(record.Value)));
  });

  it("delete: no hosted zone throws an Error (not a string) and logs the record (L-b)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { config: { hostedZoneIds: ["Z-other"] } });
    await assert.rejects(t.plugin.deleteCertificate(), (e) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /no hosted zone/);
      return true;
    });
    assert.ok(t.logs.some((l) => l.includes("remove them by hand") && l.includes(record.Name)));
  });

  it("delete sends the stored record set (its TTL and values) in the DELETE", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { records: [other, { ...same, TTL: 300 }] });
    await t.plugin.deleteCertificate();
    const change = t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand");
    assert.equal(change.input.ChangeBatch.Changes.length, 1);
    assert.equal(change.input.ChangeBatch.Changes[0].ResourceRecordSet.TTL, 300);
  });
});

describe("create-cert past RequestCertificate and pending repair (R2)", () => {
  it("requests, describes, creates the record, tags and waits for validation", async () => {
    const t = await ready([], { requestOk: true, config: { tags: { team: "x" } } });
    await t.plugin.createCertificate();
    const order = t.names();
    for (const [a, b] of [
      ["RequestCertificateCommand", "DescribeCertificateCommand"],
      ["DescribeCertificateCommand", "ChangeResourceRecordSetsCommand"],
      ["ChangeResourceRecordSetsCommand", "AddTagsToCertificateCommand"],
    ]) {
      assert.ok(order.indexOf(a) !== -1 && order.indexOf(a) < order.indexOf(b), `${a} before ${b}`);
    }
    assert.ok(t.logs.some((l) => l.includes("successfully created and validated")));
  });

  it("re-runs the DNS step for an existing PENDING_VALIDATION certificate without a new request", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("RequestCertificateCommand"));
    const change = t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand");
    assert.equal(change.input.ChangeBatch.Changes[0].ResourceRecordSet.Name, record.Name);
  });

  it("the pending repair is idempotent when the record already exists", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], {
      records: [{ Name: record.Name, Type: "CNAME", ResourceRecords: [{ Value: record.Value }] }],
    });
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("leaves an existing ISSUED certificate alone (tag only)", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })]);
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("DescribeCertificateCommand"));
    assert.ok(!t.names().includes("RequestCertificateCommand"));
  });
});

const unpopulated = (n, polls = Infinity) => {
  let seen = 0;
  return (cmd) => {
    seen++;
    const populated = seen > polls;
    return {
      Certificate: {
        CertificateArn: cmd.input.CertificateArn,
        DomainName: DOMAIN,
        Status: "PENDING_VALIDATION",
        DomainValidationOptions: [
          populated
            ? { DomainName: DOMAIN, ResourceRecord: record, ValidationStatus: "PENDING_VALIDATION" }
            : { DomainName: DOMAIN, ValidationStatus: "PENDING_VALIDATION" },
        ],
      },
    };
  };
};

describe("validation records not published yet (N1)", () => {
  it("fresh request: polls every 5 s, then creates the record and waits", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: unpopulated(1, 3) });
    await t.plugin.createCertificate();
    const delays = t.calls.filter((c) => c.name === "delay").map((c) => c.input);
    assert.deepEqual(delays, [10000, 5000, 5000, 5000]);
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.deepEqual(t.calls.find((c) => c.name === "wait").input.maxWaitTime, undefined);
    assert.ok(!t.logs.some((l) => l.includes("already exist")));
  });

  it("fresh request: fails after 2 minutes naming the domain, without creating or waiting", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: unpopulated(1) });
    await assert.rejects(t.plugin.createCertificate(), (e) => {
      assert.ok(e.message.includes(DOMAIN) && e.message.includes("2 minutes"));
      return true;
    });
    assert.equal(t.calls.filter((c) => c.name === "delay" && c.input === 5000).length, 24);
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.ok(!t.names().includes("wait"));
  });

  it("repair path: same polling and the same failure", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, describe: unpopulated(1) });
    await assert.rejects(t.plugin.createCertificate(), /not published the DNS validation record for orbit\.example\.com/);
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.ok(!t.logs.some((l) => l.includes("already exist")));
  });

  it("repair path: populated after a few polls, then repaired", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, describe: unpopulated(1, 2) });
    await t.plugin.createCertificate();
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("an empty DomainValidationOptions list counts as not published", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], {
      describe: (cmd) => ({ Certificate: { CertificateArn: cmd.input.CertificateArn, DomainName: DOMAIN, DomainValidationOptions: [] } }),
    });
    await assert.rejects(t.plugin.createCertificate(), /not published/);
  });

  it("'already exist' is logged only when a record was found", async () => {
    const found = await ready([], {
      records: [{ Name: record.Name, Type: "CNAME", ResourceRecords: [{ Value: record.Value }] }],
    });
    await found.plugin.createRecordSetForDnsValidation(describeResult(1));
    assert.ok(found.logs.some((l) => l.includes("already exist")));
    const none = await ready([]);
    await none.plugin.createRecordSetForDnsValidation({ Certificate: { DomainValidationOptions: [{ DomainName: "x.other.org", ResourceRecord: record }] } });
    assert.ok(!none.logs.some((l) => l.includes("already exist")));
  });
});

describe("pending repair (L1, L3)", () => {
  const present = [{ Name: record.Name, Type: "CNAME", ResourceRecords: [{ Value: record.Value }] }];
  const withExtraDomain = (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "PENDING_VALIDATION",
      DomainValidationOptions: [
        { DomainName: DOMAIN, ResourceRecord: record, ValidationStatus: "PENDING_VALIDATION" },
        { DomainName: "extra.other.org", ResourceRecord: { ...record, Name: "_e.extra.other.org." }, ValidationStatus: "PENDING_VALIDATION" },
      ],
    },
  });

  it("killed-run re-run: records all in place, so it waits for validation like a fresh request", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, records: present });
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
    const wait = t.calls.find((c) => c.name === "wait");
    assert.ok(wait, "waited");
    assert.equal(wait.input.maxWaitTime, undefined);
  });

  it("record just created on a re-run: also waits the full time", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true });
    await t.plugin.createCertificate();
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.equal(t.calls.find((c) => c.name === "wait").input.maxWaitTime, undefined);
  });

  it("a waiter TimeoutError is not swallowed on the re-run path", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { records: present });
    t.plugin.validationWaiter = async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    await assert.rejects(t.plugin.createCertificate(), /timed out/);
  });

  const warned = (t) => t.logs.filter((l) => l.includes("no configured hosted zone covers extra.other.org"));
  const stillPending = (cmd) => withExtraDomain(cmd);
  const externalSuccess = (cmd) => {
    const d = withExtraDomain(cmd);
    d.Certificate.DomainValidationOptions[1].ValidationStatus = "SUCCESS";
    return d;
  };

  it("a SAN whose zone is elsewhere and already SUCCESS is left alone: no warning, waits, passes (re-run)", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, records: present, describe: externalSuccess });
    await t.plugin.createCertificate();
    assert.equal(warned(t).length, 0);
    assert.ok(t.names().includes("wait"));
  });

  it("a SAN whose zone is elsewhere and already SUCCESS is left alone (fresh request)", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: externalSuccess });
    await t.plugin.createCertificate();
    assert.equal(warned(t).length, 0);
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.ok(t.names().includes("wait"));
  });

  it("an unmatched SAN still PENDING warns and lets the waiter decide: success when it validates", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, records: present, describe: stillPending });
    await t.plugin.createCertificate();
    assert.equal(warned(t).length, 1);
    assert.match(warned(t)[0], /added outside this plugin/);
    assert.ok(warned(t)[0].includes(arn(1)));
    assert.ok(t.names().includes("wait"));
  });

  it("an unmatched SAN still PENDING: a waiter timeout is the failure (fresh request)", async () => {
    const t = await ready([], { requestOk: true, describe: stillPending });
    t.plugin.validationWaiter = async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    await assert.rejects(t.plugin.createCertificate(), /timed out/);
    assert.equal(warned(t).length, 1);
    assert.equal(t.calls.find((c) => c.name === "ChangeResourceRecordSetsCommand").input.ChangeBatch.Changes[0].ResourceRecordSet.Name, record.Name);
  });

  it("waitForValidation false with an unmatched SAN: warns and returns", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: stillPending, config: { waitForValidation: false } });
    await t.plugin.createCertificate();
    assert.equal(warned(t).length, 1);
    assert.ok(!t.names().includes("wait"));
  });

  it("waitForValidation false still returns on a re-run when everything is in place", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, records: present, config: { waitForValidation: false } });
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("wait"));
  });

  it("waitForValidation false writes the pending ARN to the cert info file", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, config: { waitForValidation: false } });
    const written = [];
    t.plugin.writeCertificateInfoToFile = (a) => written.push(a);
    await t.plugin.createCertificate();
    assert.deepEqual(written, [arn(99)]);
  });

  it("a fresh request keeps the full wait", async () => {
    const t = await ready([], { requestOk: true, waitStub: true });
    await t.plugin.createCertificate();
    assert.equal(t.calls.find((c) => c.name === "wait").input.maxWaitTime, undefined);
  });
});

describe("polling stops on status and validation method (L2)", () => {
  const failed = (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "FAILED",
      FailureReason: "CAA_ERROR",
      DomainValidationOptions: [{ DomainName: DOMAIN }],
    },
  });
  const email = (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "PENDING_VALIDATION",
      DomainValidationOptions: [{ DomainName: DOMAIN, ValidationMethod: "EMAIL" }],
    },
  });

  it("a certificate that turns FAILED fails at once with the status and reason", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: failed });
    await assert.rejects(t.plugin.createCertificate(), /is FAILED \(CAA_ERROR\)/);
    assert.equal(t.calls.filter((c) => c.name === "delay" && c.input === 5000).length, 0);
  });

  it("a certificate that turns FAILED after a few polls stops there", async () => {
    let n = 0;
    const t = await ready([], {
      requestOk: true,
      describe: (cmd) => (++n < 3 ? unpopulated(1)(cmd) : failed(cmd)),
    });
    await assert.rejects(t.plugin.createCertificate(), /FAILED/);
    assert.equal(t.calls.filter((c) => c.name === "delay" && c.input === 5000).length, 2);
  });

  it("EMAIL validation fails at once and says so", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { describe: email });
    await assert.rejects(t.plugin.createCertificate(), /EMAIL validation for orbit\.example\.com; only DNS/);
    assert.equal(t.calls.filter((c) => c.name === "delay").length, 0);
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
  });

  it("a certificate that became ISSUED while polling is returned without waiting", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], {
      describe: (cmd) => ({ Certificate: { ...describeResult(1).Certificate, Status: "ISSUED" } }),
    });
    await t.plugin.createCertificate();
    assert.equal(t.calls.filter((c) => c.name === "delay").length, 0);
  });
});

describe("resolver warning for a pending certificate (L4)", () => {
  it("names the pending ARN and waitForValidation when no ISSUED certificate matches", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    const r = await t.plugin.getCertificateProperty({ address: "CertificateArn", params: [DOMAIN] });
    assert.deepEqual(r, { value: null });
    const text = t.out.join("\n");
    assert.ok(text.includes(arn(1)) && text.includes("PENDING_VALIDATION") && text.includes("waitForValidation: false"));
    assert.ok(!text.includes("was not found"));
  });

  it("the old-style resolver says the same and returns an empty string", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    assert.equal(await t.plugin.getCertificatePropertyOld(`certificate:${DOMAIN}.CertificateArn`), "");
    assert.ok(t.out.join("\n").includes(arn(1)));
  });

  it("keeps the plain warning when nothing matches at all", async () => {
    const t = await ready([]);
    await t.plugin.getCertificateProperty({ address: "CertificateArn", params: [DOMAIN] });
    assert.ok(t.out.join("\n").includes("was not found"));
  });

  it("keeps the plain warning when the certificate exists but lacks the property", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })]);
    await t.plugin.getCertificateProperty({ address: "NoSuchProperty", params: [DOMAIN] });
    assert.ok(t.out.join("\n").includes("was not found"));
  });
});

describe("smaller review items", () => {
  it("remove-cert falls back to the Type from DescribeCertificate when the summary has none", async () => {
    const noType = { ...cert(1, "ISSUED", { NotBefore: "2026-01-01" }) };
    delete noType.Type;
    const ok = await ready([noType], {
      describe: (cmd) => ({ Certificate: { ...describeResult(1).Certificate, Type: "AMAZON_ISSUED" } }),
    });
    await ok.plugin.deleteCertificate();
    assert.ok(ok.names().includes("DeleteCertificateCommand"));

    for (const type of ["IMPORTED", undefined]) {
      const t = await ready([noType], {
        describe: () => ({ Certificate: { CertificateArn: arn(1), Type: type } }),
      });
      await assert.rejects(t.plugin.deleteCertificate(), /refusing to remove/);
      assert.ok(!t.names().includes("DeleteCertificateCommand"));
    }
  });

  it("remove-cert describes the certificate once when the summary has no Type", async () => {
    const noType = { ...cert(1, "ISSUED", { NotBefore: "2026-01-01" }) };
    delete noType.Type;
    const t = await ready([noType], {
      describe: () => ({ Certificate: { ...describeResult(1).Certificate, Type: "AMAZON_ISSUED" } }),
    });
    await t.plugin.deleteCertificate();
    assert.equal(t.names().filter((n) => n === "DescribeCertificateCommand").length, 1);
  });

  it("tagCertificate does nothing when no tags are configured", async () => {
    const t = await ready([]);
    await t.plugin.tagCertificate(arn(1));
    assert.equal(t.calls.length, 0);
  });

  it("tagCertificate replaces the tags when some are configured", async () => {
    const t = await ready([], { config: { tags: { team: "x" } } });
    await t.plugin.tagCertificate(arn(1));
    assert.ok(t.names().includes("ListTagsForCertificateCommand"));
    assert.ok(t.names().includes("AddTagsToCertificateCommand"));
  });

  it("matches hosted zones on a label boundary", async () => {
    const t = await ready([]);
    const p = t.plugin;
    assert.equal(p.inHostedZone("a.example.com", "example.com"), true);
    assert.equal(p.inHostedZone("example.com", "example.com."), true);
    assert.equal(p.inHostedZone("*.example.com", "example.com"), true);
    assert.equal(p.inHostedZone("badexample.com", "example.com"), false);
  });

  it("does not create a record in a zone that only matches without a dot boundary", async () => {
    const t = await ready([]);
    const result = await t.plugin.createRecordSetForDnsValidation({
      Certificate: { DomainValidationOptions: [{ DomainName: "badexample.com", ResourceRecord: record }] },
    });
    assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.deepEqual(result.unmatched, ["badexample.com"]);
  });

  it("names the domain when no hosted zone is found", async () => {
    const t = await ready([], { config: { hostedZoneIds: ["Z-other"] } });
    await assert.rejects(t.plugin.getHostedZoneIds(), /no hosted zone found for orbit\.example\.com/);
    assert.ok(!t.logs.some((l) => l.includes("certificate validation failed")));
  });
});

describe("waitForValidation option", () => {
  for (const value of [false, "false"]) {
    it(`create-cert returns after creating the record and tagging when waitForValidation is ${JSON.stringify(value)}`, async () => {
      const t = await ready([], { requestOk: true, waitStub: true, config: { waitForValidation: value, tags: { team: "x" } } });
      await t.plugin.createCertificate();
      assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
      assert.ok(t.names().includes("AddTagsToCertificateCommand"));
      assert.ok(!t.names().includes("wait"));
      assert.ok(t.logs.some((l) => l.includes("waitForValidation is false")));
    });
  }

  it("also skips the bounded wait on the pending repair path", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, config: { waitForValidation: false } });
    await t.plugin.createCertificate();
    assert.ok(t.names().includes("ChangeResourceRecordSetsCommand"));
    assert.ok(!t.names().includes("wait"));
  });

  for (const config of [{}, { waitForValidation: true }, { waitForValidation: "true" }]) {
    it(`waits for validation by default (${JSON.stringify(config)})`, async () => {
      const t = await ready([], { requestOk: true, waitStub: true, config });
      await t.plugin.createCertificate();
      assert.ok(t.names().includes("wait"));
    });
  }

  it("rejects an ambiguous value", async () => {
    const t = build([], { config: { waitForValidation: "no" } });
    await assert.rejects(t.plugin.initializeVariables(), /waitForValidation must be true or false, got 'no'/);
  });
});

describe("log prefix names the step that failed", () => {
  const failing = (t, name, error) => {
    const send = t.plugin.acm.send;
    t.plugin.acm.send = async (cmd) => {
      if (cmd.constructor.name === name) {
        throw new Error(error);
      }
      return send(cmd);
    };
  };

  it("request failure: only 'could not request cert'", async () => {
    const t = await ready([]);
    await assert.rejects(t.plugin.createCertificate(), /REQUEST_CERTIFICATE_CALLED/);
    assert.ok(t.logs.some((l) => l.startsWith("could not request cert")));
    assert.ok(!t.logs.some((l) => l.startsWith("could not get cert info") || l.startsWith("could not get certs")));
  });

  it("describe failure: 'could not get cert info'", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    failing(t, "DescribeCertificateCommand", "DescribeBoom");
    await assert.rejects(t.plugin.createCertificate(), /DescribeBoom/);
    assert.ok(t.logs.some((l) => l.startsWith("could not get cert info")));
  });

  it("record creation failure: 'could not create the dns validation record(s)'", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true });
    const send = t.plugin.route53.send;
    t.plugin.route53.send = async (cmd) => {
      if (cmd.constructor.name === "ChangeResourceRecordSetsCommand") {
        throw new Error("ChangeBoom");
      }
      return send(cmd);
    };
    await assert.rejects(t.plugin.createCertificate(), /ChangeBoom/);
    assert.ok(t.logs.some((l) => l.startsWith("could not create the dns validation record(s)")));
    assert.ok(!t.logs.some((l) => l.startsWith("could not get cert info")));
  });

  it("tagging failure: 'could not tag the certificate'", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, config: { tags: { team: "x" } } });
    failing(t, "AddTagsToCertificateCommand", "TagBoom");
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    assert.ok(t.logs.some((l) => l.startsWith("could not tag the certificate")));
  });

  it("validation failure keeps the waiter's own message and no extra prefix", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")]);
    t.plugin.validationWaiter = async () => {
      throw new Error("WaitBoom");
    };
    await assert.rejects(t.plugin.createCertificate(), /WaitBoom/);
    assert.ok(t.logs.some((l) => l.startsWith("certificate validation failed")));
    assert.ok(!t.logs.some((l) => l.startsWith("could not get cert info")));
  });

  it("listing failure: 'could not get certs'", async () => {
    const t = await ready([]);
    failing(t, "ListCertificatesCommand", "ListBoom");
    await assert.rejects(t.plugin.createCertificate(), /ListBoom/);
    assert.ok(t.logs.some((l) => l.startsWith("could not get certs")));
  });
});

describe("no configured zone covers any domain that needs validation (L-1)", () => {
  const onlyExternal = (status = "PENDING_VALIDATION") => (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "PENDING_VALIDATION",
      DomainValidationOptions: [
        { DomainName: "extra.other.org", ResourceRecord: { ...record, Name: "_e.extra.other.org." }, ValidationStatus: status },
      ],
    },
  });
  const coveredAndExternal = (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "PENDING_VALIDATION",
      DomainValidationOptions: [
        { DomainName: DOMAIN, ResourceRecord: record, ValidationStatus: "PENDING_VALIDATION" },
        { DomainName: "extra.other.org", ResourceRecord: { ...record, Name: "_e.extra.other.org." }, ValidationStatus: "PENDING_VALIDATION" },
      ],
    },
  });
  const setups = {
    "fresh request": { list: [], requestOk: true },
    "re-run": { list: [cert(1, "PENDING_VALIDATION")] },
  };

  for (const [name, setup] of Object.entries(setups)) {
    for (const waitForValidation of [true, false]) {
      it(`${name}, waitForValidation ${waitForValidation}: fails at once naming the domains and the zones, no waiter call`, async () => {
        const t = await ready(setup.list, {
          requestOk: setup.requestOk,
          waitStub: true,
          describe: onlyExternal(),
          config: { waitForValidation },
        });
        await assert.rejects(t.plugin.createCertificate(), (e) => {
          assert.ok(e.message.includes("extra.other.org"), "domain");
          assert.ok(e.message.includes("example.com"), "zone");
          assert.match(e.message, /hostedZoneNames or hostedZoneIds/);
          return true;
        });
        assert.ok(!t.names().includes("wait"));
        assert.ok(!t.names().includes("ChangeResourceRecordSetsCommand"));
      });
    }
  }

  it("all domains already SUCCESS with no configured zone: passes and waits (nothing to do)", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, describe: onlyExternal("SUCCESS") });
    await t.plugin.createCertificate();
    assert.ok(t.names().includes("wait"));
    assert.ok(!t.logs.some((l) => l.includes("no configured hosted zone")));
  });

  it("all domains already SUCCESS with no configured zone and waitForValidation false: passes", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, describe: onlyExternal("SUCCESS"), config: { waitForValidation: false } });
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("wait"));
  });

  it("one domain covered and one not: still the warning and the waiter (unchanged)", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: coveredAndExternal });
    await t.plugin.createCertificate();
    assert.ok(t.logs.some((l) => l.includes("no configured hosted zone covers extra.other.org")));
    assert.ok(t.names().includes("wait"));
  });

  it("a covered domain whose record already exists counts as covered", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], {
      waitStub: true,
      describe: coveredAndExternal,
      records: [{ Name: record.Name, Type: "CNAME", ResourceRecords: [{ Value: record.Value }] }],
    });
    await t.plugin.createCertificate();
    assert.ok(t.names().includes("wait"));
  });

  it("an existing ISSUED certificate is not described or checked for zones", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { waitStub: true });
    await t.plugin.createCertificate();
    assert.ok(!t.names().includes("DescribeCertificateCommand"));
  });
});

describe("one log line per failure (tagging and records)", () => {
  it("a tagging failure on the repair path logs one line", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, config: { tags: { team: "x" } } });
    const send = t.plugin.acm.send;
    t.plugin.acm.send = async (cmd) => {
      if (cmd.constructor.name === "AddTagsToCertificateCommand") {
        throw new Error("TagBoom");
      }
      return send(cmd);
    };
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    assert.equal(t.logs.filter((l) => /tag/i.test(l) && !l.startsWith("tagging certificate")).length, 1);
    assert.ok(!t.logs.some((l) => l.startsWith("tagging certificate failed")));
  });

  it("a tagging failure on an existing ISSUED certificate is also labelled", async () => {
    const t = await ready([cert(1, "ISSUED", { NotBefore: "2026-01-01" })], { config: { tags: { team: "x" } } });
    const send = t.plugin.acm.send;
    t.plugin.acm.send = async (cmd) => {
      if (cmd.constructor.name === "AddTagsToCertificateCommand") {
        throw new Error("TagBoom");
      }
      return send(cmd);
    };
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    assert.equal(t.logs.filter((l) => l.startsWith("could not tag the certificate")).length, 1);
  });

  it("a record creation failure logs one line", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true });
    const send = t.plugin.route53.send;
    t.plugin.route53.send = async (cmd) => {
      if (cmd.constructor.name === "ChangeResourceRecordSetsCommand") {
        throw new Error("ChangeBoom");
      }
      return send(cmd);
    };
    await assert.rejects(t.plugin.createCertificate(), /ChangeBoom/);
    assert.equal(t.logs.filter((l) => /record/.test(l) && /could not/.test(l)).length, 1);
  });
});

describe("tags are applied before the no-zone fail-fast (round 7)", () => {
  const onlyExternal = (cmd) => ({
    Certificate: {
      CertificateArn: cmd.input.CertificateArn,
      Status: "PENDING_VALIDATION",
      DomainValidationOptions: [
        { DomainName: "extra.other.org", ResourceRecord: { ...record, Name: "_e.extra.other.org." }, ValidationStatus: "PENDING_VALIDATION" },
      ],
    },
  });
  const failTagging = (t) => {
    const send = t.plugin.acm.send;
    t.plugin.acm.send = async (cmd) => {
      if (cmd.constructor.name === "AddTagsToCertificateCommand") {
        throw new Error("TagBoom");
      }
      return send(cmd);
    };
  };

  for (const waitForValidation of [true, false]) {
    it(`fresh request, waitForValidation ${waitForValidation}: tags, then the fail-fast error`, async () => {
      const t = await ready([], { requestOk: true, waitStub: true, describe: onlyExternal, config: { tags: { team: "x" }, waitForValidation } });
      await assert.rejects(t.plugin.createCertificate(), /cover none of the domains/);
      const order = t.names();
      assert.ok(order.includes("AddTagsToCertificateCommand"), "tagged");
      assert.ok(!order.includes("wait"));
    });
  }

  it("re-run on a pending certificate in the same state: tagged, then fails fast", async () => {
    const t = await ready([cert(1, "PENDING_VALIDATION")], { waitStub: true, describe: onlyExternal, config: { tags: { team: "x" } } });
    await assert.rejects(t.plugin.createCertificate(), /cover none of the domains/);
    assert.equal(t.calls.find((c) => c.name === "AddTagsToCertificateCommand").input.CertificateArn, arn(1));
  });

  it("a tagging failure is the error reported; the fail-fast is not reached", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: onlyExternal, config: { tags: { team: "x" } } });
    failTagging(t);
    await assert.rejects(t.plugin.createCertificate(), (e) => {
      assert.match(e.message, /TagBoom/);
      return true;
    });
    assert.ok(t.logs.some((l) => l.startsWith("could not tag the certificate")));
  });

  it("when tagging fails the zone problem is still logged before the tag error is rethrown", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: onlyExternal, config: { tags: { team: "x" } } });
    failTagging(t);
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    const zone = t.logs.findIndex((l) => l.includes("cover none of the domains") && l.includes("extra.other.org") && l.includes("example.com"));
    const tag = t.logs.findIndex((l) => l.startsWith("could not tag the certificate"));
    assert.ok(zone !== -1, "zone message logged");
    assert.ok(zone < tag, "zone message comes before the tag failure line");
    assert.ok(!t.names().includes("wait"));
  });

  it("a tagging failure with a covered domain does not log the no-zone message", async () => {
    const t = await ready([], {
      requestOk: true,
      waitStub: true,
      config: { tags: { team: "x" } },
    });
    failTagging(t);
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    assert.ok(!t.logs.some((l) => l.includes("cover none")));
  });

  it("the unmatched-domain warning is printed before tagging", async () => {
    const t = await ready([], {
      requestOk: true,
      waitStub: true,
      config: { tags: { team: "x" } },
      describe: (cmd) => ({
        Certificate: {
          CertificateArn: cmd.input.CertificateArn,
          Status: "PENDING_VALIDATION",
          DomainValidationOptions: [
            { DomainName: DOMAIN, ResourceRecord: record, ValidationStatus: "PENDING_VALIDATION" },
            { DomainName: "extra.other.org", ResourceRecord: { ...record, Name: "_e.extra.other.org." }, ValidationStatus: "PENDING_VALIDATION" },
          ],
        },
      }),
    });
    failTagging(t);
    await assert.rejects(t.plugin.createCertificate(), /TagBoom/);
    const warn = t.logs.findIndex((l) => l.includes("no configured hosted zone covers extra.other.org"));
    const tag = t.logs.findIndex((l) => l.startsWith("could not tag the certificate"));
    assert.ok(warn !== -1 && warn < tag);
  });

  it("without tags configured the fail-fast makes no tag call", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: onlyExternal });
    await assert.rejects(t.plugin.createCertificate(), /cover none of the domains/);
    assert.ok(!t.names().includes("AddTagsToCertificateCommand"));
    assert.ok(!t.names().includes("ListTagsForCertificateCommand"));
  });

  it("the error says to add the records outside the plugin and re-run once ACM shows them validated", async () => {
    const t = await ready([], { requestOk: true, waitStub: true, describe: onlyExternal });
    await assert.rejects(t.plugin.createCertificate(), (e) => {
      assert.ok(
        e.message.includes("add the validation records outside this plugin; once ACM shows those domains validated, run create-cert again.")
      );
      assert.ok(!e.message.includes("add the records outside"));
      return true;
    });
  });
});
