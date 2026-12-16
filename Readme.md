# serverless-certificate-creator

[![serverless](http://public.serverless.com/badges/v3.svg)](http://www.serverless.com)
[![MIT licensed](https://img.shields.io/badge/license-MIT-blue.svg)](https://raw.githubusercontent.com/amplify-education/serverless-domain-manager/master/LICENSE)

# Table of Contents

- [Description](#description)
- [Installation](#installation)
- [Usage Requirements](#usage-requirements)
- [Usage](#usage)
- [Configuration Reference](#configuration-reference)
- [Combine with serverless-domain-manager](#combine-with-serverless-domain-manager)
  * [Examples](#examples)
- [Changelog](#changelog)
- [License](#license)

# Description

This serverless plugin creates and manages ACM certificates for your custom domains in API Gateway.
Use it in your CI/CD flow to automatically create a certificate, create the necessary Route 53 record sets to validate the certificate via DNS validation, and wait until the certificate has been validated.

## Key Features

- Automatic ACM certificate creation with DNS validation
- Route 53 record set management for certificate validation
- Tag synchronisation on existing certificates
- Configurable key algorithm (defaults to `EC_prime256v1`)
- Certificate info export to YAML files
- Full pagination support for accounts with 100+ certificates
- Compatible with **Serverless Framework v3 and v4**

# Installation

```bash
npm i serverless-certificate-creator-v3 --save-dev
```

> **Note:** The npm package name is `serverless-certificate-creator-v3` starting from v2.0.0.

# Usage Requirements

Make sure you have the following installed before starting:
* [Node.js](https://nodejs.org/en/download/) >= v18.0.0
* [npm](https://www.npmjs.com/get-npm)
* [Serverless Framework](https://serverless.com/framework/docs/providers/aws/guide/installation/) >= v3.0.0 or [OSLS](https://github.com/pocketenv-io/osls) (compatible with both)

# Usage

Open `serverless.yml` and add the following:

```yaml
plugins:
  - serverless-certificate-creator-v3

custom:
  customCertificate:
    # required
    certificateName: 'abc.somedomain.io'
    # optional
    idempotencyToken: 'abcsomedomainio'
    # required if hostedZoneIds is not set (can also be an array)
    hostedZoneNames: 'somedomain.io.'
    # required if hostedZoneNames is not set
    hostedZoneIds: 'XXXXXXXXX'
    # optional – default is false. When true, a YAML file with the certificate ARN
    # is written after running `serverless create-cert` (can also be an array)
    writeCertInfoToFile: false
    # optional – only used when writeCertInfoToFile is true
    certInfoFileName: 'cert-info.yml'
    # optional – default is us-east-1 (required for Edge-type API Gateway domains)
    region: eu-west-1
    # optional – key algorithm for the certificate (default: EC_prime256v1)
    keyAlgorithm: 'EC_prime256v1'
    # optional – Subject Alternative Names
    subjectAlternativeNames:
      - 'www.somedomain.io'
      - 'def.somedomain.io'
    # optional – tags applied to the certificate in ACM
    tags:
      Name: 'somedomain.com'
      Environment: 'prod'
    # optional – default false. Use UPSERT instead of CREATE for DNS records
    rewriteRecords: false
    # optional – default true. Set to false to skip certificate management for a stage
    enabled: true
```

Now you can run:

```bash
serverless create-cert
```

To remove the certificate and delete the CNAME record sets from Route 53, run:

```bash
serverless remove-cert
```

Certificates are also automatically created during `serverless deploy` and cleaned up during `serverless remove`.

# Configuration Reference

| Option | Required | Default | Description |
|---|---|---|---|
| `certificateName` | **Yes** | — | The domain name for the certificate |
| `hostedZoneNames` | Yes* | — | Route 53 hosted zone name(s). Required if `hostedZoneIds` is not set |
| `hostedZoneIds` | Yes* | — | Route 53 hosted zone ID(s). Required if `hostedZoneNames` is not set |
| `idempotencyToken` | No | `''` | Idempotency token for the ACM request |
| `region` | No | `us-east-1` | AWS region for the certificate |
| `keyAlgorithm` | No | `EC_prime256v1` | Key algorithm for the certificate (e.g. `RSA_2048`, `EC_prime256v1`) |
| `subjectAlternativeNames` | No | `[]` | Additional domain names for the certificate |
| `tags` | No | — | Key-value pairs to tag the certificate in ACM |
| `writeCertInfoToFile` | No | `false` | Write certificate ARN to a YAML file |
| `certInfoFileName` | No | `cert-info.yml` | Filename(s) for certificate info output |
| `rewriteRecords` | No | `false` | Use UPSERT instead of CREATE for DNS validation records |
| `enabled` | No | `true` | Enable/disable the plugin for a given stage |
| `failOnMultiple` | No | `false` | `true` or `"true"` makes every lookup (the `certificate` resolvers, `create-cert`) throw instead of picking one when two or more `ISSUED` certificates match the domain. The deploy summary only prints a warning. Any value other than `true`/`false` is an error |
| `waitForValidation` | No | `true` | When `false`, `create-cert` returns right after the DNS validation record is created (and the certificate tagged) instead of waiting up to 15 minutes for validation. The certificate is then still `PENDING_VALIDATION`, and with `writeCertInfoToFile` the cert info file gets that pending ARN. A later step that needs the certificate (the `certificate` resolvers, a deploy) can fail or resolve to null until ACM has validated it; the resolver warning names the pending ARN |

## Certificate selection

The `certificate` variable resolvers and the deploy summary use only certificates with status `ISSUED` (the summary also shows a `PENDING_VALIDATION` one, with its status). When several `ISSUED` certificates match the same domain (for example during a reissue), the newest is used: latest `NotBefore`, then the latest of `IssuedAt`, `ImportedAt` and `CreatedAt`, then the latest `NotAfter`, then `CertificateArn` so the result is always the same. Expiry is not the first key because a reissue can expire earlier than the original (shorter certificate lifetimes) or keep the old expiry. A warning lists every matching ARN and the chosen one, once per domain. With `failOnMultiple` the lookup throws instead.

Because the newest wins, an Amazon-issued certificate that auto-renewed after you requested a replacement is the one used. The warning names both, so check it, or set `failOnMultiple`.

## create-cert

`create-cert` uses the same rule. It first waits up to 2 minutes for ACM to publish the DNS validation record, then creates the records and waits up to 15 minutes for validation (unless `waitForValidation` is `false`). It fails at once, instead of waiting, when the certificate is no longer `PENDING_VALIDATION` (for example `FAILED`, with ACM's failure reason) or when a domain uses a validation method other than DNS. A domain (for example a SAN) with no configured hosted zone is not an error on its own: the plugin creates the records it can and logs a warning that the record for that domain must be added outside the plugin (another account, external DNS); a domain ACM already shows as validated is left out of the warning. If the record never appears, the wait ends with the validation timeout. The exception is a configuration that covers none of the domains still needing validation (typically a wrong `hostedZoneNames` or the wrong stage's zone): then no record can be created, and `create-cert` fails at once, whatever `waitForValidation` says, naming the domains and the configured zones. The certificate is tagged first, so it is not left untagged; if tagging itself fails, the zone problem is still logged and the tagging error is the one thrown.

If a certificate is still `PENDING_VALIDATION` it is not requested again: `create-cert` runs the same steps for it (creating a missing validation record is safe to repeat), so a run that was killed after the request is repaired by running `create-cert` again, and that run waits for validation like a fresh one, so the deploy after it finds an `ISSUED` certificate. When only an `EXPIRED`, `FAILED` or other dead certificate exists, a new one is requested.

Validation records are placed in the configured hosted zone whose name equals the domain or is a parent of it on a label boundary (`badexample.com` is not in `example.com`). Tags are only touched when `tags` is configured. Since 2.4.5, removing `tags` from the config no longer clears the tags already on the certificate; with tags configured they still replace the existing ones.

Unless `rewriteRecords` is set, the plugin first looks up each validation record (one `ListResourceRecordSets` call per record) and leaves it alone when it already exists with the same name, type and value (ACM reuses it per domain). If that lookup is denied it warns and sends a plain `CREATE`. A record with the same name and a different value still makes `CREATE` fail unless `rewriteRecords` is set.

IAM permissions on the hosted zone: `route53:ListHostedZones`, `route53:ListResourceRecordSets` (recommended, see above) and `route53:ChangeResourceRecordSets`; and for ACM `acm:ListCertificates`, `acm:RequestCertificate`, `acm:DescribeCertificate`, `acm:AddTagsToCertificate`, `acm:RemoveTagsFromCertificate`, `acm:ListTagsForCertificate` and `acm:DeleteCertificate`.

## remove-cert

`remove-cert` removes only Amazon-issued certificates (`Type` `AMAZON_ISSUED`, read from `DescribeCertificate` when the list does not carry it): an imported certificate is refused, naming its ARN, before anything is deleted. It refuses when more than one `ISSUED` or `PENDING_VALIDATION` certificate matches the domain, whatever `failOnMultiple` says, and lists the ARNs. With exactly one live match it removes that one and logs the dead ones it left in place; with no live match it removes a single dead certificate (`EXPIRED`, `FAILED` and so on) and refuses when there are several. It deletes the certificate first and the DNS validation records only after that succeeded; if the DNS step fails, the log lists the record names and values to remove by hand.

# Combine with serverless-domain-manager

If you combine this plugin with [serverless-domain-manager](https://github.com/amplify-education/serverless-domain-manager) you can automate the complete process of creating a custom domain with a certificate.

## Examples

Install the plugins:

```bash
npm i serverless-certificate-creator-v3 --save-dev
npm i serverless-domain-manager --save-dev
```

Open `serverless.yml` and add the following:

```yaml
plugins:
  - serverless-certificate-creator-v3
  - serverless-domain-manager

custom:
  customDomain:
    domainName: abc.somedomain.io
    certificateName: 'abc.somedomain.io'
    basePath: ''
    stage: ${self:provider.stage}
    createRoute53Record: true
  customCertificate:
    certificateName: 'abc.somedomain.io'
    idempotencyToken: 'abcsomedomainio'
    hostedZoneNames: 'somedomain.io.'
    region: eu-west-1
    enabled: true
    rewriteRecords: false
```

Now you can run:

```bash
serverless create-cert
serverless create_domain
```

Please make sure to check out the complete sample project [here](https://github.com/schwamster/serverless-certificate-creator/tree/master/examples/certificate-creator-example).

### Reference Certificate Arn via variableResolvers

Since version 1.2.0 of this plugin you can use the following syntax to access the certificate's ARN in other plugins:

```
${certificate:${self:custom.customCertificate.certificateName}:CertificateArn}
```

If you are on Serverless >= 2.27.0 and have elected to use the variable resolver `variablesResolutionMode: 20210219`, use this syntax:

```
${certificate:${self:custom.customCertificate.certificateName}.CertificateArn}
```

For the variable resolver `variablesResolutionMode: 20210326`, the supported syntax is:

```
${certificate(${self:custom.customCertificate.certificateName}):CertificateArn}
```

See the Serverless [docs](https://serverless.com/framework/docs/providers/aws/guide/plugins#custom-variable-types) for more information.

# Changelog

### v2.2.2
- Add configurable `keyAlgorithm` option (defaults to `EC_prime256v1`)
- Bump AWS SDK and dev-dependency versions

### v2.2.1
- Revert hosted zone ID/name lower-case normalisation

### v2.2.0
- Improve hosted zone handling and matching

### v2.1.0
- Convert codebase to ESM (`"type": "module"`)

### v2.0.1
- Modernize dependencies and imports

### v2.0.0
- **Breaking:** Migrate from AWS SDK v2 to AWS SDK v3 (modular `@aws-sdk/client-acm` and `@aws-sdk/client-route-53`)
- **Breaking:** Rename npm package to `serverless-certificate-creator-v3`
- **Breaking:** Require Node.js >= 18.0.0
- Add Serverless Framework v3 and v4 compatibility
- Add tag synchronisation on existing certificates
- Full async/await rewrite
- Pagination support for 100+ certificates

### v1.5.x and earlier
- See [original repository](https://github.com/schwamster/serverless-certificate-creator) for historical changelog

# License

Copyright (c) 2018 Bastian Töpfer, contributors.

Released under the [MIT license](https://tldrlegal.com/license/mit-license).