# Lafken Framework - Agent Guidelines

> Lafken is a TypeScript-first, decorator-based serverless framework that bridges application code and AWS infrastructure through CDKTN (CDK for Terraform). Developers write decorated TypeScript classes; Lafken generates Terraform configuration and bundles Lambda code automatically.

## Quick Reference

- **Monorepo**: pnpm workspaces + Turborepo
- **Language**: TypeScript 5.9+ with `experimentalDecorators` and `emitDecoratorMetadata`
- **Build**: `tsc` per package, output to `lib/`
- **Test**: Vitest with SWC plugin for decorator support
- **Lint/Format**: Biome (single quotes, semicolons, 90-char lines, 2-space indent)
- **Commits**: Conventional commits (feat, fix, docs, style, refactor, perf, test, chore, ci, revert)
- **Node**: >= 20.19, pnpm 10.29+
- **Current version**: 0.8.1

## Architecture Overview

```
User Code (decorated TypeScript classes)
  -> Reflect.defineMetadata() captures infrastructure intent
  -> createApp() orchestrates the lifecycle:
       -> AppStack (extends TerraformStack)
       -> Resolvers: beforeCreate -> create (per module resource) -> afterCreate
       -> Aspects apply tags
       -> lafkenResource.callDependentCallbacks() resolves deferred deps
       -> lambdaAssets.createAssets() bundles Lambda code via Rolldown
       -> app.synth() generates Terraform JSON in cdktf.out/
```

## Monorepo Structure

```
packages/
  main/          - App + module orchestration (createApp, createModule, AppStack, StackModule)
  common/        - Shared decorators, types, metadata utilities, constants
  resolver/      - Base resolver infrastructure (LambdaHandler, Role, ResourceOutput, LambdaAssets)
  api/           - REST API Gateway (@Api, @Get, @Post, etc.)
  dynamo/        - DynamoDB tables (@Table, @PartitionKey, @SortKey, @Field) + query builder
  queue/         - SQS queues (@Queue, @Standard, @Fifo) + service client
  schedule/      - EventBridge schedules (@Schedule, @Cron)
  state-machine/ - Step Functions (@StateMachine, @NestedStateMachine, @State)
  bucket/        - S3 buckets (@Bucket) + service client
  event/         - EventBridge rules (@EventRule, @Rule)
  auth/          - Cognito User Pools + identity providers
apps/
  example/       - Pokemon API demo showcasing all features
```

## Package Export Convention

Packages expose up to 3 entry points via conditional exports:
- `./main` — Decorators and types used in application code
- `./resolver` — Terraform resource generation (used in `createApp()`)
- `./service` — Runtime SDK clients for use inside Lambda handlers (dynamo, queue, bucket)

```json
"exports": {
  "./main": { "import": "./lib/main/index.js", "types": "./lib/main/index.d.ts" },
  "./resolver": { "import": "./lib/resolver/index.js", "types": "./lib/resolver/index.d.ts" },
  "./service": { "import": "./lib/service/index.js", "types": "./lib/service/index.d.ts" }
}
```

## Core Concepts

### 1. Resource Decorator (`@lafken/common`)

Every AWS resource starts with a **class decorator** created via `createResourceDecorator()`:

```typescript
// packages/queue/src/main/queue/queue.ts
export const RESOURCE_TYPE = 'QUEUE' as const;

export const Queue = createResourceDecorator({
  type: RESOURCE_TYPE,      // matches resolver.type
  callerFileIndex: 5,       // stack trace depth to find source file
});
```

What it does:
- Only runs in build environment (`LAFKEN_BUILD=true`)
- Stores metadata via `Reflect.defineMetadata(ResourceReflectKeys.resource, {...}, constructor)`
- Metadata includes: `type`, `name`, `foldername`, `filename`, `originalName`, `minify`

### 2. Lambda Decorator (`@lafken/common`)

Handler methods use decorators created via `createLambdaDecorator()`:

```typescript
export const Standard = createLambdaDecorator<StandardProps, QueueLambdaMetadata>({
  getLambdaMetadata: (props, methodName) => ({
    ...props,
    queueName: props.queueName || methodName,
    name: methodName,
    isFifo: false,
  }),
  argumentParser,  // custom event extraction logic
});
```

What it does:
- At build time: stores handler metadata via `Reflect.defineMetadata(LambdaReflectKeys.handlers, [...])`
- At runtime: wraps the method to inject parsed arguments (`@Event`, `@Context`)

### 3. Resolver (`@lafken/resolver`)

Resolvers implement `ResolverType` and create CDKTN (Terraform) resources:

```typescript
interface ResolverType {
  type: string;                                                    // matches RESOURCE_TYPE
  beforeCreate?: (scope: AppStack) => Promise<void> | void;        // create shared resources
  create: (module: AppModule, resource: ClassResource) => void;    // per-resource creation
  afterCreate?: (scope: AppStack) => Promise<void> | void;         // finalize (e.g., deploy stage)
}
```

### 4. CDKTN Resource Class

Terraform resources extend `lafkenResource.make(CdktnResource)`:

```typescript
class Queue extends lafkenResource.make(SqsQueue) {
  constructor(scope, id, props) {
    super(scope, `${id}-queue`, { /* terraform properties */ });
    this.isGlobal(scope.id, handler.queueName);       // register in global registry
    new ResourceOutput<QueueOutputAttributes>(this, handler.outputs);  // export outputs
  }
}
```

`lafkenResource.make()` adds:
- `isGlobal(module, id)` — registers the resource for cross-module references
- `isDependent(callback)` — defers resolution until all resources exist
- `getResource(module, id)` — retrieves a globally registered resource

### 5. Lambda Handler (`@lafken/resolver`)

`LambdaHandler` wraps CDKTN's `LambdaFunction` and resolves config via context hierarchy:

```
Lambda-specific props -> Module context -> App context -> Defaults (runtime: 22)
```

Features:
- Resolves `SSM::STRING::path` and `SSM::SECURE_STRING::path` env vars to `DataAwsSsmParameter`
- Manages Lambda permissions (`LambdaPermission`)
- Associates IAM role (global, module, or per-handler)

### 6. IAM Role (`@lafken/resolver`)

`Role` extends `IamRole` and auto-generates policy statements from service names:

```typescript
// Service -> IAM actions mapping
dynamodb  -> dynamodb:Query, Scan, GetItem, PutItem, DeleteItem, UpdateItem, BatchGetItem
s3        -> s3:GetObject, PutObject, ListBucket, DeleteObject, ...
lambda    -> lambda:InvokeFunction
cloudwatch -> logs:CreateLogGroup, CreateLogStream, PutLogEvents, ...
sqs       -> sqs:SendMessage, ReceiveMessage, DeleteMessage, GetQueueAttributes
state_machine -> states:StartExecution, StopExecution, DescribeExecution
kms       -> kms:Decrypt, Encrypt, GenerateDataKey, ...
ssm       -> ssm:GetParameter, PutParameter, DescribeParameters
event     -> events:PutEvents, PutRule, DescribeRule
```

Supports custom `PermissionService` with specific actions/resources, and `ServiceFunction` callbacks for dynamic resolution.

### 7. Lambda Asset Bundling

`LambdaAssets` singleton manages code bundling:
1. `initializeMetadata()` — collects handler class/method info per file
2. Rolldown builds with `LafkenBuildPlugin` — wraps methods as `exports.methodName_ClassName`
3. Output: `.out/<sha1>/index.js` (minified CommonJS)
4. `TerraformAsset` wraps as deployable archive

### 8. Context & Configuration Inheritance

`AppContext` stores config in CDKTN construct node metadata:
- **App level** (`ContextName.app`) — global Lambda defaults
- **Module level** (`ContextName.module`) — per-module overrides
- Lambda-specific `lambda` prop — per-handler overrides

### 9. Aspects & Tagging

`AppAspect` (implements `IAspect`) visits all constructs to apply tags:
- App tags: `{ 'lafken:app': appName, ...globalTags }`
- Module tags: `{ 'lafken:module': moduleName, ...moduleTags }`
- More specific tags override less specific ones

### 10. Resource Outputs

`ResourceOutput` exports resource attributes as:
- **SSM Parameter Store**: `{ type: 'ssm', name: '/path', value: 'arn', secure?: true }`
- **Terraform Output**: `{ type: 'output', name: 'output_name', value: 'arn' }`

---

## How to Add a New AWS Resource Package

Follow the `@lafken/queue` package as the canonical reference. The pattern has 4 layers:

### Step 1: Create Package Structure

```
packages/<resource-name>/
  src/
    main/               <- Decorators + types (user-facing)
      <resource>/
        <resource>.ts          <- Resource + Lambda decorators
        <resource>.types.ts    <- Props, metadata types, output attributes
      index.ts
    resolver/           <- Terraform generation (used in createApp)
      <resource>/
        <resource>.ts          <- CDKTN resource class
        <resource>.types.ts    <- Resolver-internal types
      resolver.ts              <- ResolverType implementation
      index.ts
    service/            <- (optional) Runtime SDK client
      client/
      repository/ or commands/
      index.ts
  package.json
  tsconfig.json
  tsconfig.build.json
  vitest.config.ts
  vitest.setup.ts
```

### Step 2: Define the Resource Decorator (`main/`)

```typescript
// main/<resource>/<resource>.ts
import { createResourceDecorator } from '@lafken/common';

export const RESOURCE_TYPE = '<RESOURCE_TYPE>' as const;

export const MyResource = createResourceDecorator<MyResourceProps>({
  type: RESOURCE_TYPE,
  callerFileIndex: 5,
  getMetadata: (props) => props,  // optional: transform props before storing
});
```

### Step 3: Define Lambda Handler Decorators (`main/`)

```typescript
// For resources that trigger Lambda functions
import { createLambdaDecorator, createEventDecorator } from '@lafken/common';

export const MyHandler = createLambdaDecorator<HandlerProps, HandlerMetadata>({
  getLambdaMetadata: (props, methodName) => ({
    ...props,
    name: methodName,
  }),
  argumentParser: {
    [LambdaArgumentTypes.event]: ({ event, methodName, target }) => {
      // Transform raw AWS event into typed payload
      return transformedEvent;
    },
  },
});

// For typed event payloads
export const Event = createEventDecorator({ prefix: 'my-resource' });
```

### Step 4: Define Types (`main/`)

```typescript
// main/<resource>/<resource>.types.ts
import type { LambdaMetadata, LambdaProps, ResourceOutputType } from '@lafken/common';

export type MyResourceOutputAttributes = 'arn' | 'id';

export interface MyResourceProps {
  name?: string;
  // resource-specific configuration
  lambda?: LambdaProps;
  outputs?: ResourceOutputType<MyResourceOutputAttributes>;
}

export interface MyHandlerMetadata extends LambdaMetadata {
  // handler-specific metadata computed from props
}
```

### Step 5: Implement the Resolver (`resolver/`)

```typescript
// resolver/resolver.ts
import { getResourceHandlerMetadata, getResourceMetadata } from '@lafken/common';
import { lambdaAssets, type ResolverType } from '@lafken/resolver';
import { RESOURCE_TYPE } from '../main';
import { MyTerraformResource } from './<resource>/<resource>';

export class MyResourceResolver implements ResolverType {
  public type = RESOURCE_TYPE;

  // Optional: create shared/global resources
  // public beforeCreate(scope: AppStack) { }

  public create(module: AppModule, resource: ClassResource) {
    const metadata = getResourceMetadata(resource);
    const handlers = getResourceHandlerMetadata(resource);

    // Register Lambda handlers for bundling
    lambdaAssets.initializeMetadata({
      foldername: metadata.foldername,
      filename: metadata.filename,
      minify: metadata.minify,
      className: metadata.originalName,
      methods: handlers.map((h) => h.name),
    });

    // Create Terraform resources
    for (const handler of handlers) {
      new MyTerraformResource(module, `${metadata.name}-${handler.name}`, {
        resourceMetadata: metadata,
        classResource: resource,
        handler,
      });
    }
  }

  // Optional: finalize after all modules processed
  // public afterCreate(scope: AppStack) { }
}
```

### Step 6: Implement the CDKTN Resource (`resolver/<resource>/`)

```typescript
// resolver/<resource>/<resource>.ts
import { CdktnAwsResource } from '@cdktn/provider-aws/lib/...';
import { lafkenResource, LambdaHandler, ResourceOutput } from '@lafken/resolver';

export class MyTerraformResource extends lafkenResource.make(CdktnAwsResource) {
  constructor(scope: AppModule, id: string, props: MyResourceProps) {
    super(scope, `${id}-suffix`, {
      // Map decorator props -> Terraform resource properties
      name: props.handler.name,
      // ...other CDKTN properties
    });

    // Register globally for cross-resource references
    this.isGlobal(scope.id, props.handler.name);

    // Create associated Lambda function
    const lambdaHandler = new LambdaHandler(this, `${id}-handler`, {
      ...props.handler,
      originalName: props.resourceMetadata.originalName,
      filename: props.resourceMetadata.filename,
      foldername: props.resourceMetadata.foldername,
      suffix: 'my-resource',
      principal: '<aws-service>.amazonaws.com',
    });

    // Create event source mapping or trigger
    // ...

    // Export outputs
    new ResourceOutput(this, props.handler.outputs);
  }
}
```

### Step 7: Configure package.json

```json
{
  "name": "@lafken/<resource-name>",
  "version": "0.8.1",
  "type": "module",
  "exports": {
    "./main": {
      "import": "./lib/main/index.js",
      "types": "./lib/main/index.d.ts"
    },
    "./resolver": {
      "import": "./lib/resolver/index.js",
      "types": "./lib/resolver/index.d.ts"
    }
  },
  "scripts": {
    "build": "tsc -p ./tsconfig.build.json",
    "dev": "tsc -w",
    "test": "vitest",
    "check-types": "tsc --noEmit",
    "clean": "rm -rf ./lib",
    "prepublishOnly": "pnpm build"
  },
  "dependencies": {
    "reflect-metadata": "^0.2.2"
  },
  "peerDependencies": {
    "@cdktn/provider-aws": "^23.3.0",
    "@lafken/common": "workspace:*",
    "@lafken/resolver": "workspace:*",
    "cdktn": "^0.22.0",
    "constructs": "^10.4.2"
  },
  "devDependencies": {
    "@lafken/common": "workspace:*",
    "@lafken/resolver": "workspace:*",
    "cdktn-vitest": "^1.0.0",
    "vitest": "^4.1.0",
    "@vitest/runner": "^4.1.0",
    "unplugin-swc": "^1.5.5",
    "@swc/core": "^1.12.4"
  }
}
```

### Step 8: Add Service Layer (Optional)

For resources that need runtime SDK interaction inside Lambda handlers:

```typescript
// service/client/client.ts
import { SomeAWSClient } from '@aws-sdk/client-...';

export const createClient = () => new SomeAWSClient({});

// service/commands/ or service/repository/
// Typed wrappers around AWS SDK operations
```

Add `@aws-sdk/client-...` as a dependency (not peer) and export via `./service`.

---

## Existing Resource Packages Reference

| Package | Decorator(s) | RESOURCE_TYPE | Resolver | Has Service |
|---------|-------------|---------------|----------|-------------|
| api | `@Api`, `@Get/@Post/@Put/@Patch/@Delete/@Head/@Any` | `API` | `ApiResolver` | No |
| dynamo | `@Table`, `@PartitionKey/@SortKey/@Field` | `TABLE` | `DynamoResolver` | Yes (query builder, repository, transaction) |
| queue | `@Queue`, `@Standard/@Fifo` | `QUEUE` | `QueueResolver` | Yes (SQS client, commands) |
| schedule | `@Schedule`, `@Cron` | `SCHEDULE` | `ScheduleResolver` | No |
| state-machine | `@StateMachine/@NestedStateMachine`, `@State` | `STATE_MACHINE` | `StateMachineResolver` | No |
| bucket | `@Bucket` | `BUCKET` | `BucketResolver` | Yes (S3 client, repository) |
| event | `@EventRule`, `@Rule` | `EVENT_RULE` | `EventRuleResolver` | No |
| auth | `@UserPool` | `AUTH` | `AuthResolver` | No |

## Key Design Patterns

### Decorator Metadata Flow
```
@Decorator(props)
  -> Reflect.defineMetadata(key, metadata, target)
  -> getResourceMetadata(classRef) reads it back
  -> Resolver uses metadata to create CDKTN constructs
```

### Lifecycle Hooks
```
beforeCreate  -> Create shared/global resources (API Gateway, DynamoDB tables)
create        -> Per-resource creation (methods, queue handlers, cron jobs)
afterCreate   -> Finalize (API deployment stage, extend callbacks)
```

### Global Resource Registry
```typescript
this.isGlobal(scopeId, resourceName);                    // register
lafkenResource.getResource<T>(scopeId, resourceName);    // retrieve
```
Used for cross-resource references (e.g., API integration with a DynamoDB table or SQS queue).

### Deferred Dependencies
```typescript
this.isDependent(() => {
  // Runs after all resources created + afterCreate hooks
  // Used when a resource needs to reference another that hasn't been created yet
});
```

## Testing Patterns

- Tests use Vitest with SWC plugin for decorator transpilation
- Infrastructure tests use `cdktn-vitest` for snapshot testing of generated Terraform
- Service tests use `aws-sdk-client-mock` for DynamoDB/SQS mocking
- Test files: `src/**/*.spec.ts`
- Run: `pnpm test` (per package) or `pnpm test` (root, via Turborepo)

## Commands

```bash
pnpm build          # Build all packages
pnpm test           # Run all tests (concurrency=4)
pnpm lint           # Biome lint
pnpm format         # Biome format
pnpm check-types    # TypeScript type check
pnpm clean          # Remove build artifacts
pnpm changeset      # Create a changeset for versioning
```

## Code Style Rules

- Single quotes, semicolons always, 2-space indent
- 90-character line width
- Arrow functions always use parentheses
- No unused variables/imports (auto-fixed by Biome)
- No explicit `any` (linter rule disabled but prefer avoiding)
- `strictPropertyInitialization: false` (required for decorator pattern)

## Important Conventions

1. **RESOURCE_TYPE must be unique** across all packages and match between decorator and resolver
2. **callerFileIndex** in `createResourceDecorator` depends on stack trace depth; test with `console.trace()` if decorators aren't capturing file paths correctly
3. **Build environment** is enabled via `LAFKEN_BUILD=true`; decorators are no-ops outside build
4. **Lambda handler export format**: `exports.methodName_ClassName = instance.methodName.bind(instance)`
5. **Resource naming**: resolvers typically suffix IDs with the resource type (e.g., `-queue`, `-api`, `-handler`)
6. **Outputs** follow the pattern: `ResourceOutputType<AttributeUnion>` with SSM or Terraform output types
7. **Services** can be strings (predefined), `PermissionService` objects (custom actions), or `ServiceFunction` callbacks (dynamic)
8. **Peer dependencies**: CDKTN packages and `@lafken/common`/`@lafken/resolver` are always peers
9. **No runtime decorator execution** in Lambda — decorators only run during `cdktn synth`
