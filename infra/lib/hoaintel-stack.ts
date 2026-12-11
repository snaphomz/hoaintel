// The infrastructure, as code.
//
// Two rules shape this stack, and both come from the design rather than from AWS taste:
//
//   - the bucket holds four kinds of object and exactly one of them may expire (§3.3), so the
//     lifecycle rule is a prefix filter on `jobs/` and nothing else;
//   - the concurrency cap fails fast at the controller (§7.6), so the controller needs
//     `s3:ListBucket` on `_index/running/` — a permission the reference architecture omitted, and
//     whose absence would make every upload a 500.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Size,
  Stack,
  aws_apigatewayv2 as apigw,
  aws_apigatewayv2_integrations as integrations,
  aws_cloudwatch_actions as cwactions,
  aws_ecr as ecr,
  aws_ecr_assets as ecrAssets,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_destinations as destinations,
  aws_logs as logs,
  aws_s3 as s3,
  aws_sns as sns,
  aws_sns_subscriptions as subscriptions,
  type StackProps,
} from "aws-cdk-lib";
import type { Construct } from "constructs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CODE = join(REPO, "infra", "build", "fn");

export interface HoaintelProps extends StackProps {
  demo?: boolean;
  /** Hours a job's artifacts survive. Every other prefix is exempt. */
  retentionHours: number;
  /** Reviews allowed to run at once. Must never exceed reserved concurrency. */
  maxActiveJobs: number;
  /** SSM parameters holding the model keys. Never the keys themselves. */
  keys?: { anthropic?: string; openai?: string };
  /** A stub model endpoint, for a deployment that must not spend money. */
  modelBase?: string;
  /** The origin the SPA is served from. CORS for the browser's direct uploads is scoped to it. */
  publicOrigin?: string;
  /**
   * The AWS endpoint every client in the stack should use. Unset against real AWS; set to Floci's
   * address for a local deployment (§13.1). The application never names an endpoint itself.
   */
  endpoint?: string;
  /**
   * An image that already exists, because the pipeline built and pushed it (§12). Omitted, CDK
   * builds `Dockerfile.lambda` itself.
   *
   * `uri` exists for a local registry: Floci serves its ECR on a `localhost` name that no CDK image
   * source can produce, so the URI is set on the underlying function directly.
   */
  image?: { repositoryName?: string; tag?: string; uri?: string };
}

export class HoaintelStack extends Stack {
  constructor(scope: Construct, id: string, props: HoaintelProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------- storage
    const bucket = new s3.Bucket(this, "State", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // No versioning. A conditional write evaluates against the current version only, and a
      // 24-hour artefact has no history worth keeping.
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
      // The browser uploads straight to S3 (section 5.2), so the bucket has to admit a cross-origin
      // POST from the page's own origin. Without this the presigned POST is correct and the upload
      // still fails, in the browser, with a CORS error the server never sees.
      cors: [
        {
          allowedMethods: [
            s3.HttpMethods.POST,
            s3.HttpMethods.PUT,
            s3.HttpMethods.GET,
            s3.HttpMethods.HEAD,
          ],
          allowedOrigins: [props.publicOrigin ?? "*"],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [
        {
          // Job keys are `jobs/{userId}/{jobId}/…`, so one fixed prefix covers all of them. That is
          // why the layout is not `{userId}/jobs/…`: a varying first segment cannot be filtered, and
          // a bucket-wide rule would delete the user tokens and the SPA.
          prefix: "jobs/",
          expiration: Duration.hours(props.retentionHours),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // ------------------------------------------------------------- the worker
    // A container image, because poppler and the Python exporter must travel with the code.
    const repository = ecr.Repository.fromRepositoryName(
      this,
      "WorkerImage",
      props.image?.repositoryName ?? "hoaintel-worker",
    );
    // A fixed name, because the worker must know its own ARN to hand a job on, and referencing
    // `worker.functionArn` from the function's own environment is a CloudFormation cycle.
    const workerArn = `arn:${this.partition}:lambda:${this.region}:${this.account}:function:${this.stackName}-worker`;
    const worker = new lambda.DockerImageFunction(this, "Worker", {
      functionName: `${this.stackName}-worker`,
      code: props.image
        ? lambda.DockerImageCode.fromEcr(repository, { tagOrDigest: props.image.tag ?? "latest" })
        : lambda.DockerImageCode.fromImageAsset(REPO, {
            file: "Dockerfile.lambda",
            platform: ecrAssets.Platform.LINUX_AMD64,
          }),
      architecture: lambda.Architecture.X86_64,
      memorySize: 2048,
      // 900 s is the platform ceiling for a function without a capacity provider — Floci refuses a
      // higher value outright, and the CDK validator flags it. The worker's own budget is 840 s.
      timeout: Duration.seconds(900),
      ephemeralStorageSize: Size.mebibytes(2048),
      reservedConcurrentExecutions: props.demo ? 2 : 5,
      logGroup: new logs.LogGroup(this, "WorkerLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      environment: {
        S3_BUCKET: bucket.bucketName,
        WORKER_ARN: workerArn,
        HOAINTEL_RUNS_DIR: "/tmp/runs",
        DOC_TIMEOUT_MS: "300000",
        DEEP_TIMEOUT_MS: "600000",

        ...endpointEnv(props.endpoint),
        // The OCR stage: one page per request, three at a time, its own timeout and retry budget.
        OCR_PAGES_PER_DOCUMENT: "10",
        OCR_CONCURRENCY: "3",
        OCR_TIMEOUT_MS: "90000",
        OCR_RETRIES: "1",
        OCR_IMAGE_DETAIL: "high",
        PAGE_DPI: "140",
        DEEP_VISION_PAGES: "40",
        DEEP_VISION_PAGES_TOTAL: "80",
        // Pinned here, not left to the code default: the default for the deep pass is sonnet, and a
        // deployment must not spend sonnet money because a variable was not set.
        QUICK_MODEL: "gpt-4o-mini",
        DEEP_MODEL: "claude-haiku-5-5",
        DEEP_MAX_TOKENS: "25000",
        ...(props.modelBase ? { HOAINTEL_TEST_MODEL_BASE: props.modelBase, AI_PROVIDER: "direct" } : {}),
        ...keyEnv(props.keys),
      },
    });
    // A worker that runs out of its 840 s budget hands the rest of the job to a fresh invocation of
    // itself, so it needs permission to invoke exactly one function: this one.
    worker.addToRolePolicy(new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [workerArn] }));

    if (props.image?.uri) {
      // The one place the abstraction does not reach: a registry reachable only by a localhost name.
      (worker.node.defaultChild as lambda.CfnFunction).code = { imageUri: props.image.uri };
    }

    bucket.grantReadWrite(worker);
    if (props.keys?.anthropic || props.keys?.openai) {
      worker.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: Object.values(props.keys)
            .filter((name): name is string => Boolean(name))
            .map((name) => `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${name}`),
        }),
      );
    }

    // A crashed invocation must still reach a terminal status. Zero retries: a retry repeats the
    // packet review's model spend (§7.1), and the checkpoint already makes a manual retry cheap.
    const failures = new sns.Topic(this, "WorkerFailures");
    const failureHandler = new lambda.Function(this, "FailureHandler", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "dist/server/failure-handler.handler",
      code: lambda.Code.fromAsset(CODE),
      timeout: Duration.seconds(30),
      environment: { S3_BUCKET: bucket.bucketName, ...endpointEnv(props.endpoint) },
      logGroup: new logs.LogGroup(this, "FailureHandlerLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    bucket.grantReadWrite(failureHandler);
    // Lambda publishes to this topic as itself, not as the function's role, so the topic policy has
    // to admit the service — `addSubscription` alone only admits the subscriber.
    failures.grantPublish(new iam.ServicePrincipal("lambda.amazonaws.com"));
    failures.addSubscription(new subscriptions.LambdaSubscription(failureHandler));
    worker.configureAsyncInvoke({ retryAttempts: 0, onFailure: new destinations.SnsDestination(failures) });

    // ----------------------------------------------------------- the controller
    const controller = new lambda.Function(this, "Controller", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "dist/server/controller-handler.handler",
      code: lambda.Code.fromAsset(CODE),
      memorySize: 512,
      timeout: Duration.seconds(29),
      environment: {
        S3_BUCKET: bucket.bucketName,
        MAX_ACTIVE_JOBS: String(props.maxActiveJobs),
        WORKER_ARN: worker.functionArn,
        ...(props.demo ? { HOAINTEL_DEMO_MODE: "1" } : {}),
        ...endpointEnv(props.endpoint),
      },
      logGroup: new logs.LogGroup(this, "ControllerLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // Object-level access for everything it reads and signs...
    bucket.grantReadWrite(controller);
    // ...and the one bucket-level permission the concurrency check needs. Scoped to the prefix so a
    // leak here cannot enumerate user data.
    controller.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [bucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": ["_index/running/*"] } },
      }),
    );
    worker.grantInvoke(controller);

    const api = new apigw.HttpApi(this, "Api", {
      defaultIntegration: new integrations.HttpLambdaIntegration("ToController", controller),
      ...(props.demo ? {
        corsPreflight: {
          allowOrigins: [props.publicOrigin!],
          allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.OPTIONS],
          allowHeaders: ["content-type", "if-none-match", "x-job-access"],
          exposeHeaders: ["etag"],
          maxAge: Duration.minutes(10),
        },
      } : {}),
    });
    if (props.demo) {
      const stage = api.defaultStage?.node.defaultChild as apigw.CfnStage;
      stage.defaultRouteSettings = { throttlingRateLimit: 10, throttlingBurstLimit: 20 };
    }

    // ------------------------------------------------------------- the sweeper
    const sweeper = new lambda.Function(this, "Sweeper", {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: "dist/server/sweeper.handler",
      code: lambda.Code.fromAsset(CODE),
      memorySize: 512,
      timeout: Duration.seconds(60),
      environment: { S3_BUCKET: bucket.bucketName, ...endpointEnv(props.endpoint) },
      logGroup: new logs.LogGroup(this, "SweeperLogs", {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    bucket.grantReadWrite(sweeper);
    new events.Rule(this, "SweepSchedule", {
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(sweeper)],
    });

    // ---------------------------------------------------------------- alarms
    for (const [name, fn] of [
      ["Worker", worker],
      ["Controller", controller],
      ["Sweeper", sweeper],
    ] as const) {
      fn.metricErrors().createAlarm(this, `${name}Errors`, {
        threshold: 1,
        evaluationPeriods: 1,
        alarmDescription: `${name} reported an error`,
      });
    }
    worker.metricDuration({ statistic: "p99" }).createAlarm(this, "WorkerDurationP99", {
      // Warn one minute before the worker's 840-second internal budget.
      threshold: 780_000,
      evaluationPeriods: 1,
    });
    worker
      .metricThrottles()
      .createAlarm(this, "WorkerThrottles", { threshold: 1, evaluationPeriods: 1 })
      .addAlarmAction(new cwactions.SnsAction(failures));
    api.metricServerError().createAlarm(this, "Api5xx", { threshold: 1, evaluationPeriods: 1 });

    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });
    new CfnOutput(this, "BucketName", { value: bucket.bucketName });
    new CfnOutput(this, "WorkerFunctionName", { value: worker.functionName });
  }
}

/**
 * The parameter *names*, not the values. A SecureString dynamic reference is rejected inside a Lambda
 * environment variable, so the function fetches the value itself once per cold start (`server/keys.ts`)
 * and the role is granted `GetParameter` on exactly these two ARNs.
 */
function keyEnv(keys: HoaintelProps["keys"]): Record<string, string> {
  const env: Record<string, string> = {};
  if (keys?.anthropic) env.ANTHROPIC_KEY_PARAM = keys.anthropic;
  if (keys?.openai) env.OPENAI_KEY_PARAM = keys.openai;
  return env;
}

/** One knob, because every SDK client in the stack reads the same variable. */
function endpointEnv(endpoint: string | undefined): Record<string, string> {
  return endpoint ? { AWS_ENDPOINT_URL: endpoint } : {};
}
