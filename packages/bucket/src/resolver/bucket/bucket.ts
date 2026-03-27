import { S3Bucket } from '@cdktn/provider-aws/lib/s3-bucket';
import { S3BucketAccelerateConfiguration } from '@cdktn/provider-aws/lib/s3-bucket-accelerate-configuration';
import { S3BucketAcl } from '@cdktn/provider-aws/lib/s3-bucket-acl';
import { S3BucketLifecycleConfiguration } from '@cdktn/provider-aws/lib/s3-bucket-lifecycle-configuration';
import { S3BucketNotification } from '@cdktn/provider-aws/lib/s3-bucket-notification';
import { S3BucketPolicy } from '@cdktn/provider-aws/lib/s3-bucket-policy';
import { S3BucketPublicAccessBlock } from '@cdktn/provider-aws/lib/s3-bucket-public-access-block';
import { S3BucketVersioningA } from '@cdktn/provider-aws/lib/s3-bucket-versioning';
import { cleanString } from '@lafken/common';
import { lafkenResource, ResourceOutput } from '@lafken/resolver';
import type { Construct } from 'constructs';
import type { BucketOutputAttributes } from '../../main';
import { getBucketInformation } from '../../service';
import type { BucketProps } from './bucket.types';

export class Bucket extends lafkenResource.make(S3Bucket) {
  constructor(scope: Construct, props: BucketProps) {
    const {
      name,
      eventBridgeEnabled,
      acl,
      forceDestroy,
      transferAcceleration,
      versioned,
      lifeCycleRules,
      tags,
      blockPublicAccess,
      enforceSSL,
    } = getBucketInformation(props.classResource);

    super(scope, `${name}-bucket`, {
      bucket: name,
      forceDestroy: forceDestroy ?? props.forceDestroy,
      tags: tags ?? {
        ...(tags || {}),
        ...(props.tags || {}),
      },
    });

    this.isGlobal('bucket', name);

    if (eventBridgeEnabled ?? props.eventBridgeEnabled) {
      new S3BucketNotification(this, `${name}-notification`, {
        bucket: this.id,
        eventbridge: true,
      });
    }

    if (acl || props.acl) {
      new S3BucketAcl(this, `${name}-acl`, {
        bucket: this.id,
        acl: acl || props.acl,
      });
    }

    if (versioned ?? props.versioned) {
      new S3BucketVersioningA(this, `${name}-versioned`, {
        bucket: this.id,
        versioningConfiguration: {
          status: 'Enabled',
        },
      });
    }

    if (transferAcceleration ?? props.transferAcceleration) {
      new S3BucketAccelerateConfiguration(this, `${name}-accelerate-config`, {
        bucket: this.id,
        status: 'Enabled',
      });
    }

    const lifeCycle = lifeCycleRules || props.lifeCycleRules || {};

    if (Object.keys(lifeCycle).length > 0) {
      new S3BucketLifecycleConfiguration(this, `${name}-lifecycle`, {
        bucket: this.id,
        rule: Object.keys(lifeCycle).map((key) => {
          const rule = lifeCycle[key];
          return {
            id: `${name}-lc-rule-${cleanString(key)}`,
            status: 'Enabled',
            filter: [
              {
                prefix: key,
                objectSizeGreaterThan: rule.condition?.objectSizeGreaterThan,
                objectSizeLessThan: rule.condition?.objectSizeLessThan,
              },
            ],
            expiration: rule.expiration
              ? [
                  {
                    days: rule.expiration.days,
                    date: rule.expiration.date
                      ? rule.expiration.date
                          .toLocaleDateString('en-GB', {
                            day: '2-digit',
                            month: '2-digit',
                            year: 'numeric',
                          })
                          .replace(/\//g, '-')
                      : undefined,
                    expiredObjectDeleteMarker: rule.expiration.expiredObjectDeleteMarker,
                  },
                ]
              : undefined,
            transition: (rule.transitions || []).map((transition) => ({
              days: transition.days,
              storageClass: transition.storage,
            })),
          };
        }),
      });
    }

    const publicAccess = blockPublicAccess ?? props.blockPublicAccess;
    if (publicAccess) {
      const isBoolean = typeof publicAccess === 'boolean';
      new S3BucketPublicAccessBlock(this, `${name}-public-access-block`, {
        bucket: this.id,
        blockPublicAcls: isBoolean ? publicAccess : publicAccess.blockPublicAcls,
        blockPublicPolicy: isBoolean ? publicAccess : publicAccess.blockPublicPolicy,
        ignorePublicAcls: isBoolean ? publicAccess : publicAccess.ignorePublicAcls,
        restrictPublicBuckets: isBoolean
          ? publicAccess
          : publicAccess.restrictPublicBuckets,
      });
    }

    const ssl = enforceSSL ?? props.enforceSSL;
    if (ssl) {
      new S3BucketPolicy(this, `${name}-ssl-policy`, {
        bucket: this.id,
        policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'EnforceSSLOnly',
              Effect: 'Deny',
              Principal: '*',
              Action: 's3:*',
              Resource: [`\${${this.fqn}.arn}`, `\${${this.fqn}.arn}/*`],
              Condition: {
                Bool: {
                  'aws:SecureTransport': 'false',
                },
              },
            },
          ],
        }),
      });
    }

    new ResourceOutput<BucketOutputAttributes>(this, props.outputs);
  }
}
