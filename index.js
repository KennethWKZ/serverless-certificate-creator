"use strict";
import chalk from "chalk";
import fs from "fs";
import { mkdirp } from "mkdirp";
import { setTimeout } from "node:timers/promises";
import path from "path";
import semver from "semver";
import YAML from "yamljs";

// AWS SDK v3 imports
import {
  ACMClient,
  AddTagsToCertificateCommand,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  KeyAlgorithm,
  ListCertificatesCommand,
  ListTagsForCertificateCommand,
  RemoveTagsFromCertificateCommand,
  RequestCertificateCommand,
  waitUntilCertificateValidated,
} from "@aws-sdk/client-acm";
import {
  ChangeResourceRecordSetsCommand,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from "@aws-sdk/client-route-53";

class CreateCertificatePlugin {
  getEchoTestValue(src) {
    return src.slice(5);
  }
  constructor(serverless, options, utils = {}) {
    this.serverless = serverless;
    this.options = options;
    this.pluginLog = utils.log;
    this.validationWaiter = waitUntilCertificateValidated;
    this.certificateListCache = null;
    this.warnedDomains = new Set();
    this.initialized = false;
    this.commands = {
      "create-cert": {
        usage: "creates a certificate for an existing domain/hosted zone",
        lifecycleEvents: ["create"],
      },
      "remove-cert": {
        usage:
          "removes the certificate previously created by create-cert command",
        lifecycleEvents: ["remove"],
      },
    };

    this.hooks = {
      "create-cert:create": this.createCertificate.bind(this),
      "after:deploy:deploy": this.certificateSummary.bind(this),
      "after:info:info": this.certificateSummary.bind(this),
      "remove-cert:remove": this.deleteCertificate.bind(this),
    };

    this.variableResolvers = {
      certificate: {
        resolver: this.getCertificatePropertyOld.bind(this),
        isDisabledAtPrepopulation: true,
        serviceName:
          "serverless-certificate-creator depends on AWS credentials.",
      },
    };

    this.configurationVariablesSources = {
      certificate: {
        resolve: this.getCertificateProperty.bind(this),
        isDisabledAtPrepopulation: true,
        serviceName:
          "serverless-certificate-creator depends on AWS credentials.",
      },
    };
  }

  /**
   * Gets the details for the custom certificate from the service settings.
   *
   * If no details have been set, `null` is returned.
   *
   * @return {Object|null}
   */
  getCustomCertificateDetails() {
    return (this.serverless.service.custom || {}).customCertificate || null;
  }

  /**
   * Resolve AWS client credentials/configuration in a framework-aware way.
   * osls v4 removed providers.aws.getCredentials() (throws
   * AWS_SDK_V2_SURFACE_REMOVED); credentials come from
   * provider.getAwsSdkV3Config().credentials instead. The returned shape
   * ({ credentials, region }) is stable across v3 and v4 so the existing
   * Object.assign/spread in initializeVariables keeps working.
   */
  async resolveCredentialsConfig() {
    const awsProvider = this.serverless.providers.aws;
    if (typeof awsProvider.getAwsSdkV3Config === "function") {
      try {
        const cfg = await awsProvider.getAwsSdkV3Config();
        return { credentials: cfg.credentials, region: cfg.region };
      } catch {
        return {};
      }
    }
    try {
      return typeof awsProvider.getCredentials === "function"
        ? awsProvider.getCredentials()
        : {};
    } catch {
      return {};
    }
  }

  async initializeVariables() {
    if (!this.initialized) {
      this.enabled = this.evaluateEnabled();
      if (this.enabled) {
        const customCertificate = this.getCustomCertificateDetails() || {};

        const credentials = await this.resolveCredentialsConfig();
        this.route53 = new Route53Client(credentials);
        this.region = customCertificate.region || "us-east-1";
        this.domain = customCertificate.certificateName;
        this.keyAlgorithm = customCertificate.keyAlgorithm || KeyAlgorithm.EC_prime256v1;
        //hostedZoneId is mapped for backwards compatibility
        this.hostedZoneIds = customCertificate.hostedZoneIds
          ? customCertificate.hostedZoneIds
          : customCertificate.hostedZoneId
          ? [].concat(customCertificate.hostedZoneId)
          : [];
        //hostedZoneName is mapped for backwards compatibility
        this.hostedZoneNames = customCertificate.hostedZoneNames
          ? customCertificate.hostedZoneNames
          : customCertificate.hostedZoneName
          ? [].concat(customCertificate.hostedZoneName)
          : [];
        const acmCredentials = Object.assign({}, credentials, {
          region: this.region,
        });
        this.acm = new ACMClient(acmCredentials);
        this.idempotencyToken = customCertificate.idempotencyToken;
        this.writeCertInfoToFile =
          customCertificate.writeCertInfoToFile || false;
        this.rewriteRecords = customCertificate.rewriteRecords || false;
        this.certInfoFileName =
          customCertificate.certInfoFileName || "cert-info.yml";
        this.subjectAlternativeNames =
          customCertificate.subjectAlternativeNames || [];
        this.tags = customCertificate.tags || {};
        this.waitForValidation = this.parseBooleanOption(
          customCertificate.waitForValidation,
          "waitForValidation",
          true
        );
        this.failOnMultiple = this.parseBooleanOption(
          customCertificate.failOnMultiple,
          "failOnMultiple",
          false
        );
      }
      this.initialized = true;
    }
  }

  /**
   * Determines whether this plug-in should be enabled.
   *
   * This method reads the customCertificate property "enabled" to see if this plug-in should be enabled.
   * If the property's value is undefined, a default value of true is assumed (for backwards
   * compatibility).
   * If the property's value is provided, this should be boolean, otherwise an exception is thrown.
   */
  evaluateEnabled() {
    const customCertificate = this.getCustomCertificateDetails();

    if (!customCertificate) {
      return false;
    }

    const enabled = customCertificate.enabled;
    if (enabled === undefined) {
      return true;
    }
    const parsed = this.parseBooleanOption(enabled, "enabled", true, true);
    return parsed;
  }

  parseBooleanOption(value, name, defaultValue, enablement = false) {
    if (value === undefined) {
      return defaultValue;
    }
    if (typeof value === "boolean") {
      return value;
    }
    if (value === "true") {
      return true;
    }
    if (value === "false") {
      return false;
    }
    throw new Error(
      enablement
        ? `serverless-certificate-creator: Ambiguous enablement boolean: '${value}'`
        : `serverless-certificate-creator: ${name} must be true or false, got '${value}'`
    );
  }

  warn(message) {
    if (this.pluginLog && typeof this.pluginLog.warning === "function") {
      this.pluginLog.warning(message);
    } else {
      this.serverless.cli.log(message);
    }
  }

  reportDisabled() {
    return Promise.resolve().then(() =>
      this.serverless.cli.log("serverless-certificate-creator: disabled.")
    );
  }

  listCertificates(NextToken) {
    return this.acm
      .send(
        new ListCertificatesCommand({
          NextToken,
          // ACM ListCertificates defaults to RSA_1024/RSA_2048 only; without
          // Includes.keyTypes every EC-key certificate is silently omitted,
          // so getExistingCertificate/the certificate: resolver miss them.
          Includes: { keyTypes: Object.values(KeyAlgorithm) },
        })
      )
      .then((data) => {
        if (data.NextToken) {
          return this.listCertificates(data.NextToken).then((moreData) => [
            ...moreData,
            ...data.CertificateSummaryList,
          ]);
        }
        return Promise.resolve(data.CertificateSummaryList);
      });
  }

  /**
   * removes all tags
   */
  removeTags(certificateArn) {
    const listTagsRequest = {
      CertificateArn: certificateArn,
    };

    return this.acm
      .send(new ListTagsForCertificateCommand(listTagsRequest))
      .then((listTagsResult) => {
        if (listTagsResult.Tags && listTagsResult.Tags.length > 0) {
          const removeTagsRequest = {
            CertificateArn: certificateArn,
            Tags: listTagsResult.Tags,
          };
          return this.acm.send(
            new RemoveTagsFromCertificateCommand(removeTagsRequest)
          );
        } else {
          return Promise.resolve();
        }
      });
  }

  /**
   * tags a certificate
   */
  tagCertificate(certificateArn) {
    if (!Object.keys(this.tags).length) {
      return Promise.resolve();
    }
    return this.removeTags(certificateArn).then(() => {
      let mappedTags = [];
      if (Object.keys(this.tags).length) {
        mappedTags = Object.keys(this.tags).map((tag) => {
          return {
            Key: tag,
            Value: this.tags[tag],
          };
        });

        const tagRequest = {
          CertificateArn: certificateArn,
          Tags: mappedTags,
        };

        this.serverless.cli.log(`tagging certificate`);
        return this.acm.send(new AddTagsToCertificateCommand(tagRequest));
      } else {
        return Promise.resolve();
      }
    });
  }

  async findCertificates(domain, { cached = false } = {}) {
    let data;
    if (cached) {
      if (!this.certificateListCache) {
        this.certificateListCache = this.listCertificates().catch((error) => {
          this.certificateListCache = null;
          throw error;
        });
      }
      data = await this.certificateListCache;
    } else {
      data = await this.listCertificates();
    }
    return data.filter((cert) => cert.DomainName === domain);
  }

  selectIssuedCertificate(matches, domain, { once = false } = {}) {
    const time = (d) => (d ? new Date(d).getTime() : 0);
    const added = (c) =>
      Math.max(time(c.IssuedAt), time(c.ImportedAt), time(c.CreatedAt));
    const issued = matches
      .filter((cert) => cert.Status === "ISSUED")
      .sort(
        (a, b) =>
          time(b.NotBefore) - time(a.NotBefore) ||
          added(b) - added(a) ||
          time(b.NotAfter) - time(a.NotAfter) ||
          String(a.CertificateArn).localeCompare(String(b.CertificateArn))
      );
    if (issued.length > 1) {
      const arns = issued.map((cert) => cert.CertificateArn);
      if (this.failOnMultiple) {
        const error = new Error(
          `serverless-certificate-creator: ${issued.length} ISSUED certificates match ${domain} and failOnMultiple is set: ${arns.join(", ")}`
        );
        error.code = "MULTIPLE_ISSUED";
        throw error;
      }
      if (!once || !this.warnedDomains.has(domain)) {
        this.warnedDomains.add(domain);
        this.warn(
          `serverless-certificate-creator: WARNING ${issued.length} ISSUED certificates match ${domain}: ${arns.join(", ")}. Using the newest (NotBefore, then issue or import time, then latest expiry): ${arns[0]}`
        );
      }
    }
    return issued[0];
  }

  async getExistingCertificate(domain, options) {
    const matches = await this.findCertificates(domain, options);
    return this.selectIssuedCertificate(matches, domain, options);
  }

  /**
   * Like getExistingCertificate, but falls back to a certificate that is still
   * PENDING_VALIDATION so create-cert never requests a duplicate.
   */
  async getExistingOrPendingCertificate(domain, options) {
    const matches = await this.findCertificates(domain, options);
    return (
      this.selectIssuedCertificate(matches, domain, options) ||
      matches
        .filter((cert) => cert.Status === "PENDING_VALIDATION")
        .sort(
          (a, b) =>
            (b.CreatedAt ? new Date(b.CreatedAt).getTime() : 0) -
              (a.CreatedAt ? new Date(a.CreatedAt).getTime() : 0) ||
            String(a.CertificateArn).localeCompare(String(b.CertificateArn))
        )[0]
    );
  }

  delay(ms) {
    return setTimeout(ms);
  }

  async getCertificateForRemoval(domain) {
    const matches = await this.findCertificates(domain);
    const describe = (certs) =>
      certs.map((cert) => `${cert.CertificateArn} (${cert.Status})`).join(", ");
    const live = matches.filter(
      (cert) => cert.Status === "ISSUED" || cert.Status === "PENDING_VALIDATION"
    );
    const candidates = live.length > 0 ? live : matches;
    if (candidates.length > 1) {
      throw new Error(
        `serverless-certificate-creator: refusing to remove, ${candidates.length} ${live.length > 0 ? "live " : ""}certificates match ${domain}: ${describe(candidates)}. Delete the extra ones in ACM first.`
      );
    }
    const target = candidates[0];
    let described;
    if (target) {
      if (!target.Type) {
        described = await this.acm.send(
          new DescribeCertificateCommand({
            CertificateArn: target.CertificateArn,
          })
        );
      }
      const type = target.Type || described.Certificate?.Type;
      if (type !== "AMAZON_ISSUED") {
        throw new Error(
          `serverless-certificate-creator: refusing to remove ${target.CertificateArn}: its type is ${type || "unknown"}, only AMAZON_ISSUED certificates are removed. Delete it in ACM by hand.`
        );
      }
    }
    const others = matches.filter((cert) => cert !== target);
    if (target && others.length > 0) {
      this.serverless.cli.log(
        `serverless-certificate-creator: leaving other certificates for ${domain} in place: ${describe(others)}`
      );
    }
    return { target, described };
  }

  writeCertificateInfoToFile(certificateArn) {
    if (!this.writeCertInfoToFile) {
      return;
    }
    const info = {
      CertificateArn: certificateArn,
      Domain: this.domain,
    };
    try {
      mkdirp.sync(path.dirname(this.certInfoFileName));
      this.serverless.cli.log(
        `Writing certificate info to ${this.certInfoFileName}`
      );
      fs.writeFileSync(this.certInfoFileName, YAML.stringify(info));
    } catch (error) {
      this.serverless.cli.log(`Unable to write to ${this.certInfoFileName}`);
      throw error;
    }
  }

  /**
   * Creates a certificate for the given options set in serverless.yml under custom->customCertificate
   */
  async createCertificate() {
    await this.initializeVariables();
    if (!this.enabled) {
      return this.reportDisabled();
    }
    this.serverless.cli.log(
      `Trying to create certificate for ${this.domain} in ${this.region} ...`
    );
    let existingCert;
    try {
      existingCert = await this.getExistingOrPendingCertificate(this.domain);
    } catch (error) {
      this.serverless.cli.log("could not get certs", error);
      console.log("problem", error);
      throw error;
    }
    if (existingCert && existingCert.Status === "PENDING_VALIDATION") {
      this.serverless.cli.log(
        `Certificate for ${this.domain} in ${this.region} is still pending validation with arn "${existingCert.CertificateArn}". Re-running the DNS validation step ...`
      );
      return this.validateRequestedCertificate(existingCert.CertificateArn);
    }
    if (existingCert) {
      this.serverless.cli.log(
        `Certificate for ${this.domain} in ${this.region} already exists with arn "${existingCert.CertificateArn}". Skipping certificate creation ...`
      );
      this.writeCertificateInfoToFile(existingCert.CertificateArn);
      return this.tagCertificate(existingCert.CertificateArn).catch((error) => {
        this.serverless.cli.log("could not tag the certificate", error);
        console.log("problem", error);
        throw error;
      });
    }

    let params = {
      DomainName: this.domain,
      ValidationMethod: "DNS",
      IdempotencyToken: this.idempotencyToken,
      KeyAlgorithm: this.keyAlgorithm,
    };

    if (this.subjectAlternativeNames && this.subjectAlternativeNames.length) {
      params.SubjectAlternativeNames = this.subjectAlternativeNames;
    }

    let requested;
    try {
      requested = await this.acm.send(new RequestCertificateCommand(params));
    } catch (error) {
      this.serverless.cli.log("could not request cert", error);
      console.log("problem", error);
      throw error;
    }
    this.serverless.cli.log(`requested cert: ${requested.CertificateArn}`);
    await this.delay(10000);
    return this.validateRequestedCertificate(requested.CertificateArn);
  }

  async describeWithValidationRecords(certificateArn) {
    const attempts = 24;
    for (let attempt = 0; ; attempt++) {
      const certificate = await this.acm.send(
        new DescribeCertificateCommand({ CertificateArn: certificateArn })
      );
      const status = certificate.Certificate.Status;
      if (status === "ISSUED") {
        return certificate;
      }
      if (status && status !== "PENDING_VALIDATION") {
        throw new Error(
          `serverless-certificate-creator: certificate ${certificateArn} is ${status}${
            certificate.Certificate.FailureReason
              ? ` (${certificate.Certificate.FailureReason})`
              : ""
          }, it cannot be validated. Fix the cause, remove the certificate and run create-cert again.`
        );
      }
      const options = certificate.Certificate.DomainValidationOptions || [];
      const notDns = options.filter(
        (option) => option.ValidationMethod && option.ValidationMethod !== "DNS"
      );
      if (notDns.length > 0) {
        throw new Error(
          `serverless-certificate-creator: certificate ${certificateArn} uses ${[...new Set(notDns.map((o) => o.ValidationMethod))].join(", ")} validation for ${notDns.map((o) => o.DomainName).join(", ")}; only DNS validation is supported. Remove the certificate and run create-cert again.`
        );
      }
      const missing =
        options.length === 0
          ? [certificate.Certificate.DomainName || this.domain]
          : options
              .filter((option) => !option.ResourceRecord)
              .map((option) => option.DomainName);
      if (missing.length === 0) {
        return certificate;
      }
      if (attempt >= attempts) {
        throw new Error(
          `serverless-certificate-creator: ACM has not published the DNS validation record for ${missing.join(", ")} (${certificateArn}) after 2 minutes. Run create-cert again later.`
        );
      }
      this.serverless.cli.log(
        `waiting for ACM to publish the DNS validation record for ${missing.join(", ")} ...`
      );
      await this.delay(5000);
    }
  }

  async validateRequestedCertificate(certificateArn) {
    let failure = "could not get cert info";
    try {
      const certificate = await this.describeWithValidationRecords(certificateArn);
      const arn = certificate.Certificate.CertificateArn;
      this.serverless.cli.log(
        `got cert info: ${arn} - ${certificate.Certificate.Status}`
      );
      failure = "could not create the dns validation record(s)";
      const result = await this.createRecordSetForDnsValidation(certificate);
      const needing = (certificate.Certificate.DomainValidationOptions || [])
        .filter((option) => option.ValidationStatus !== "SUCCESS")
        .map((option) => option.DomainName);
      const noZoneCovers =
        result.created === 0 &&
        result.existing === 0 &&
        needing.length > 0 &&
        needing.every((domain) => result.unmatched.includes(domain));
      const noZoneMessage = `serverless-certificate-creator: the configured hosted zone(s) (${result.zones.join(", ")}) cover none of the domains that still need validation (${needing.join(", ")}) for certificate ${arn}, so no validation record can be created. Check hostedZoneNames or hostedZoneIds, or add the validation records outside this plugin; once ACM shows those domains validated, run create-cert again.`;
      if (!noZoneCovers && result.unmatched.length > 0) {
        this.warn(
          `serverless-certificate-creator: no configured hosted zone covers ${result.unmatched.join(", ")}; the validation record for ${result.unmatched.length > 1 ? "them" : "it"} must be added outside this plugin, or certificate ${arn} will not validate`
        );
      }
      failure = "could not tag the certificate";
      try {
        await this.tagCertificate(arn);
      } catch (error) {
        if (noZoneCovers) {
          this.warn(noZoneMessage);
        }
        throw error;
      }
      if (noZoneCovers) {
        failure = undefined;
        throw new Error(noZoneMessage);
      }
      if (!this.waitForValidation) {
        this.serverless.cli.log(
          `certificate ${arn} is ${certificate.Certificate.Status}; waitForValidation is false, not waiting for validation`
        );
        this.writeCertificateInfoToFile(arn);
        return;
      }
      failure = undefined;
      return await this.waitUntilCertificateIsValidated(arn);
    } catch (error) {
      if (failure) {
        this.serverless.cli.log(failure, error);
      }
      console.log("problem", error);
      throw error;
    }
  }

  /**
   * Deletes the certificate for the given options set in serverless.yml under custom->customCertificate
   * (if it exists)
   */
  async deleteCertificate() {
    await this.initializeVariables();
    if (!this.enabled) {
      return this.reportDisabled();
    }
    this.serverless.cli.log(
      `Trying to delete certificate for ${this.domain} in ${this.region} ...`
    );
    return this.getCertificateForRemoval(this.domain)
      .then(({ target: existingCert, described }) => {
        if (!existingCert) {
          this.serverless.cli.log(
            `Certificate for ${this.domain} in ${this.region} does not exist. Skipping ...`
          );
          return;
        }

        let params = {
          CertificateArn: existingCert.CertificateArn,
        };

        return (described
          ? Promise.resolve(described)
          : this.acm.send(new DescribeCertificateCommand(params))
        )
          .then((certificate) =>
            this.acm
              .send(new DeleteCertificateCommand(params))
              .then(() => {
                this.serverless.cli.log(
                  `deleted cert: ${existingCert.CertificateArn}`
                );
                return this.deleteRecordSetForDnsValidation(certificate).catch(
                  (error) => {
                    this.serverless.cli.log(
                      `the certificate is deleted but its DNS validation record(s) were not; remove them by hand: ${this.validationRecords(certificate)
                        .map((r) => `${r.Type} ${r.Name} ${r.Value}`)
                        .join("; ")}`
                    );
                    throw error instanceof Error
                      ? error
                      : new Error(String(error));
                  }
                );
              })
          )
          .catch((error) => {
            this.serverless.cli.log("could not delete cert", error);
            console.log("problem", error);
            throw error;
          });
      })
      .catch((error) => {
        this.serverless.cli.log("could not get certs", error);
        console.log("problem", error);
        throw error;
      });
  }

  waitUntilCertificateIsValidated(certificateArn, { maxWaitTime = 900 } = {}) {
    this.serverless.cli.log("waiting until certificate is validated...");
    var params = {
      CertificateArn: certificateArn /* required */,
    };
    return this.validationWaiter(
      { client: this.acm, maxWaitTime },
      params
    )
      .then((data) => {
        this.serverless.cli.log(
          `cert was successfully created and validated and can be used now`
        );
        this.writeCertificateInfoToFile(certificateArn);
      })
      .catch((error) => {
        this.serverless.cli.log("certificate validation failed", error);
        console.log("problem", error);
        throw error;
      });
  }

  getHostedZoneIds() {
    return this.route53
      .send(new ListHostedZonesCommand({}))
      .then((data) => {
        let hostedZones = data.HostedZones.filter(
          (x) =>
            this.hostedZoneIds.includes(x.Id.replace(/\/hostedzone\//g, "")) ||
            this.hostedZoneNames.includes(x.Name)
        );

        if (hostedZones.length == 0) {
          throw new Error(`no hosted zone found for ${this.domain}`);
        }

        return hostedZones.map(({ Id, Name }) => {
          return {
            hostedZoneId: Id.replace(/\/hostedzone\//g, ""),
            Name: Name.substr(0, Name.length - 1),
          };
        });
      })
      .catch((error) => {
        this.serverless.cli.log(
          `could not find the hosted zone(s): ${error.message || error}`
        );
        console.log("problem", error);
        throw error;
      });
  }

  inHostedZone(name, zoneName) {
    const norm = (n) => String(n).toLowerCase().replace(/\.$/, "");
    return norm(name) === norm(zoneName) || norm(name).endsWith(`.${norm(zoneName)}`);
  }

  validationRecords(certificate) {
    const records = new Map();
    for (const option of certificate.Certificate.DomainValidationOptions || []) {
      if (option.ResourceRecord) {
        records.set(
          `${option.ResourceRecord.Type}-${option.ResourceRecord.Name}`,
          option.ResourceRecord
        );
      }
    }
    return [...records.values()];
  }

  /**
   * Looks up one record by name and type; returns it when its values include the given one.
   * Unless strict, a failed lookup (for example no route53:ListResourceRecordSets) counts as not found.
   */
  async findValidationRecord(hostedZoneId, record, { strict = false } = {}) {
    const normalize = (name) => String(name).toLowerCase().replace(/\.$/, "");
    try {
      const { ResourceRecordSets = [] } = await this.route53.send(
        new ListResourceRecordSetsCommand({
          HostedZoneId: hostedZoneId,
          StartRecordName: record.Name,
          StartRecordType: record.Type,
          MaxItems: 1,
        })
      );
      const found = ResourceRecordSets[0];
      if (
        found &&
        found.Type === record.Type &&
        normalize(found.Name) === normalize(record.Name) &&
        (found.ResourceRecords || []).some(
          (r) => normalize(r.Value) === normalize(record.Value)
        )
      ) {
        return found;
      }
    } catch (error) {
      if (strict) {
        throw error;
      }
      this.serverless.cli.log(
        `could not look up record ${record.Name} in hosted zone ${hostedZoneId} (${error.message || error}), continuing without it`
      );
    }
    return undefined;
  }

  /**
   * create the record set required for valdiation type dns. the certificate has the necessary information.
   * at least a short time after the cert has been created, thats why you should delay this call a bit after u created a new cert
   */
  createRecordSetForDnsValidation(certificate) {
    return this.getHostedZoneIds().then((hostedZoneIds) => {
      const options = (
        certificate.Certificate.DomainValidationOptions || []
      ).filter(({ ResourceRecord }) => ResourceRecord);
      const unmatched = options
        .filter(
          ({ DomainName, ValidationStatus }) =>
            ValidationStatus !== "SUCCESS" &&
            !hostedZoneIds.some(({ Name }) => this.inHostedZone(DomainName, Name))
        )
        .map(({ DomainName }) => DomainName);
      return Promise.all(
        hostedZoneIds.map(async ({ hostedZoneId, Name }) => {
          const wanted = options
            .filter(({ DomainName }) => this.inHostedZone(DomainName, Name))
            .map(({ ResourceRecord }) => ResourceRecord);
          const unique = new Map(
            wanted.map((r) => [`${r.Type}-${r.Name}`, r])
          );
          const changes = [];
          let existing = 0;
          for (const record of unique.values()) {
            if (
              !this.rewriteRecords &&
              (await this.findValidationRecord(hostedZoneId, record))
            ) {
              existing++;
              continue;
            }
            changes.push({
              Action: this.rewriteRecords ? "UPSERT" : "CREATE",
              ResourceRecordSet: {
                Name: record.Name,
                ResourceRecords: [{ Value: record.Value }],
                TTL: 60,
                Type: record.Type,
              },
            });
          }
          if (changes.length === 0) {
            if (existing > 0) {
              this.serverless.cli.log(
                `${existing} dns validation record(s) already exist with the same value, nothing to create`
              );
            }
            return { created: 0, existing };
          }

          var params = {
            ChangeBatch: {
              Changes: changes,
              Comment: `DNS Validation for certificate ${Name}`,
            },
            HostedZoneId: hostedZoneId,
          };
          return this.route53
            .send(new ChangeResourceRecordSetsCommand(params))
            .then((recordSetResult) => {
              this.serverless.cli.log(
                "dns validation record(s) created - certificate is ready for use after validation has gone through"
              );
              return { created: changes.length, existing };
            });
        })
      ).then((results) => ({
        created: results.reduce((n, r) => n + (r?.created || 0), 0),
        existing: results.reduce((n, r) => n + (r?.existing || 0), 0),
        unmatched,
        zones: hostedZoneIds.map(({ Name }) => Name),
      }));
    });
  }

  /**
   * deletes the record set required for validation type dns.
   */
  deleteRecordSetForDnsValidation(certificate) {
    return this.getHostedZoneIds().then((hostedZoneIds) => {
      return Promise.all(
        hostedZoneIds.map(async ({ hostedZoneId, Name }) => {
          const wanted = this.validationRecords(certificate).filter((r) =>
            (certificate.Certificate.DomainValidationOptions || []).some(
              (o) =>
                o.ResourceRecord === r && o.DomainName && this.inHostedZone(o.DomainName, Name)
            )
          );
          const changes = [];
          for (const record of wanted) {
            const found = await this.findValidationRecord(hostedZoneId, record, {
              strict: true,
            });
            if (found) {
              changes.push({
                Action: "DELETE",
                ResourceRecordSet: {
                  Name: found.Name,
                  ResourceRecords: found.ResourceRecords,
                  TTL: found.TTL ?? 60,
                  Type: found.Type,
                },
              });
            }
          }

          if (changes.length === 0) {
            this.serverless.cli.log(
              "no matching dns validation record(s) found in route53"
            );
            return;
          }

          var params = {
            ChangeBatch: {
              Changes: changes,
            },
            HostedZoneId: hostedZoneId,
          };
          return this.route53
            .send(new ChangeResourceRecordSetsCommand(params))
            .then((recordSetResult) => {
              this.serverless.cli.log(
                `${changes.length} dns validation record(s) deleted`
              );
            })
            .catch((error) => {
              this.serverless.cli.log(
                "could not delete record set(s) for dns validation",
                error
              );
              console.log("problem", error);
              throw error;
            });
        })
      );
    });
  }

  /**
   * Prints out a summary of all certificate related info
   */
  async certificateSummary() {
    await this.initializeVariables();
    if (!this.enabled) {
      return this.reportDisabled();
    }
    this.serverless.cli.consoleLog(
      chalk.yellow.underline("Serverless Certificate Creator Summary")
    );
    this.serverless.cli.consoleLog(chalk.yellow("Certificate"));
    let existingCertificate;
    try {
      existingCertificate = await this.getExistingOrPendingCertificate(
        this.domain
      );
    } catch (error) {
      if (error.code !== "MULTIPLE_ISSUED") {
        throw error;
      }
      this.serverless.cli.consoleLog(chalk.yellow(`  Warning: ${error.message}`));
      return true;
    }
    if (!existingCertificate) {
      this.serverless.cli.consoleLog(`  No certificate found for ${this.domain}`);
      return true;
    }
    const status =
      existingCertificate.Status === "ISSUED"
        ? ""
        : ` (${existingCertificate.Status})`;
    this.serverless.cli.consoleLog(
      `  ${existingCertificate.CertificateArn} => ${existingCertificate.DomainName}${status}`
    );
    return true;
  }

  async getCertificateProperty({ address, params }) {
    const property = address;
    const domainName = params[0];

    await this.initializeVariables();
    if (!this.enabled) {
      return Promise.resolve("");
    }

    if (!domainName) {
      return { value: null };
    }

    return this.getExistingCertificate(domainName, { cached: true, once: true })
      .then((cert) => {
        if (cert && cert[property]) {
          return {
            value: cert[property],
          };
        } else {
          return this.missingCertificateWarning(domainName, cert, "a null value").then(
            () => ({ value: null })
          );
        }
      })
      .catch((error) => this.rethrowResolverError(error));
  }

  async missingCertificateWarning(domain, cert, fallback) {
    let message = `Warning, certificate or certificate property was not found. Returning ${fallback} instead!`;
    if (!cert) {
      const pending = (
        await this.findCertificates(domain, { cached: true })
      ).filter((c) => c.Status === "PENDING_VALIDATION");
      if (pending.length > 0) {
        message = `Warning, no ISSUED certificate matches ${domain}, but ${pending
          .map((c) => `${c.CertificateArn} is ${c.Status}`)
          .join(", ")}. If create-cert ran with waitForValidation: false, wait until ACM has validated it. Returning ${fallback} instead!`;
      }
    }
    this.serverless.cli.consoleLog(chalk.yellow(message));
  }

  rethrowResolverError(error) {
    if (error.code === "MULTIPLE_ISSUED") {
      this.serverless.cli.log(
        "Could not resolve certificate: more than one ISSUED certificate matches and failOnMultiple is set"
      );
    } else {
      console.log(this.domain, this.region);
      this.serverless.cli.log(
        "Could not find certificate property attempting to create..."
      );
    }
    throw error;
  }

  async getCertificatePropertyOld(src) {
    await this.initializeVariables();
    if (!this.enabled) {
      return Promise.resolve("");
    }
    let s, domainName, property;
    let currentVersion = this.serverless.utils.getVersion();

    if (
      semver.gte(currentVersion, "3.0.0") ||
      (this.serverless.configurationInput &&
        this.serverless.configurationInput.variablesResolutionMode === 20210219)
    ) {
      // User has set variablesResolutionMode: 20210219 (https://github.com/serverless/serverless/pull/8987/files)
      // Nested paths must be resolved with '.' instead of ':'
      const srcAsArray = src.split(":")[1].split(".");
      property = srcAsArray.pop();
      domainName = srcAsArray.join(".");
    } else {
      // Deprecated once Serverless V3 released & new variable resolver becomes the default.
      [s, domainName, property] = src.split(":");
    }

    if (!domainName) {
      return "";
    }

    return this.getExistingCertificate(domainName, { cached: true, once: true })
      .then((cert) => {
        if (cert && cert[property]) {
          return cert[property];
        } else {
          return this.missingCertificateWarning(domainName, cert, "an empty string").then(
            () => ""
          );
        }
      })
      .catch((error) => this.rethrowResolverError(error));
  }
}

export default CreateCertificatePlugin;
