# HOAIntel MVP deployment

## Architecture

Render serves the React frontend on its default HTTPS domain. AWS API Gateway
exposes the backend on its default HTTPS endpoint.

### Data flow

```mermaid
flowchart LR
    Render["Render static site"] -->|"React app"| Browser["User browser"]

    subgraph AWS["AWS backend"]
        API["API Gateway"]
        Controller["Controller Lambda"]
        Worker["Worker Lambda"]
        S3[("Private S3 bucket")]
        SSM[("SSM Parameter Store")]
        API <-->|"API requests and responses"| Controller
        Controller -->|"Start review asynchronously"| Worker
        Controller <-->|"Job state and findings"| S3
        Worker <-->|"PDF inputs, status and results"| S3
        SSM -->|"Model API keys"| Worker
    end

    Browser <-->|"Job requests, results and signed URLs"| API
    Browser -->|"Direct upload via signed POST"| S3
    S3 -->|"Evidence PNGs and report PDF via signed GET"| Browser
    Worker <-->|"Document text and selected page images out, analysis back"| Models["OpenAI and Anthropic"]
```

### Review process

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API Gateway + controller Lambda
    participant S as Private S3
    participant W as Worker Lambda
    participant M as Model providers

    B->>A: Create job
    A->>S: Save job and upload manifest
    A-->>B: Return job ID, job credential and signed upload forms
    B->>S: Upload PDFs directly
    B->>A: Seal job with job credential
    A->>S: Check uploaded files
    A->>W: Invoke worker asynchronously
    A-->>B: Accept review

    par Process the review
        W->>S: Read PDFs
        W->>W: Extract text and render pages as needed
        W->>M: Request document and packet analysis
        M-->>W: Return analysis
        W->>S: Save cards, findings, evidence and report
    and Poll for updates
        loop Until ready or failed
            B->>A: Poll status with job credential
            A->>S: Read job state
            A-->>B: Return progress or terminal status
        end
    end

    opt Review is ready
        B->>A: Request findings, highlighted evidence and report link
        A-->>B: Return findings, highlight SVG and signed S3 links
        B->>S: Load the cited page image and download the report
    end
```

S3 also stores job state. CloudWatch provides logs and alarms, EventBridge
schedules cleanup, and SNS routes worker failures to a handler. GitHub Actions
deploys the AWS stack through CDK, then deploys the same validated commit to
Render. The workflow has been tested locally with mocked services. Live AWS
and Render verification is pending deployment approval.

## Render

Connect the repository's default branch as a Render static site using
[render.yaml](render.yaml) or these dashboard settings. Record the service ID and
exact HTTPS `onrender.com` origin without a trailing slash.

| Setting | Value |
| --- | --- |
| Root directory | Repository root |
| Build command | `npm ci --include=dev && npm run build:web` |
| Publish directory | `dist/web` |
| Auto-deploy | Off |
| `NODE_VERSION` | `24.19.0` |
| `SKIP_INSTALL_DEPS` | `true` so the build command performs the dependency install |
| `VITE_API_BASE_URL` | CDK's public `ApiUrl` output, set by the deploy workflow |

Render may run an initial build when creating the site. Set a placeholder
HTTPS API URL if the Blueprint asks for one before AWS is deployed. GitHub
Actions replaces it after a successful CDK deployment. Only the public API URL
goes into the frontend build. `npm run deploy:web` belongs to the legacy S3
hosting path.

## AWS and GitHub permissions

CDK creates the HTTP API, four Lambda functions and roles, a private job bucket,
an EventBridge sweep rule, an SNS failure destination, and CloudWatch logs and
alarms. The bootstrap provides the asset S3 bucket, ECR repository and deployment
roles. An AWS administrator must bootstrap the chosen account and Region.

Use a CloudFormation execution policy scoped to this deployment. It needs
resource lifecycle and tagging permissions for the synthesized S3, Lambda,
API Gateway, IAM, EventBridge, SNS and CloudWatch Logs and alarms resources.
Scope by name, Region, account and tags where the service supports it. Limit
`iam:PassRole` to the application's Lambda execution roles and condition it
on passing to Lambda. Include CloudFormation's access to the bootstrap assets
and bootstrap parameter metadata. The worker role reads the two SSM parameters
and the S3 job bucket, publishes failure records and may reinvoke itself.
Validate the execution policy against the synthesized template and your
account's permissions boundaries before deploying.

```bash
npm ci
export AWS_REGION=us-east-1
export AWS_ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
export CDK_EXECUTION_POLICY_ARN="arn:aws:iam::${AWS_ACCOUNT_ID}:policy/HoaintelCdkExecution"
npx cdk bootstrap "aws://${AWS_ACCOUNT_ID}/${AWS_REGION}" \
  --cloudformation-execution-policies "$CDK_EXECUTION_POLICY_ARN"
```

Create or reuse the IAM OIDC provider `https://token.actions.githubusercontent.com`
with audience `sts.amazonaws.com`. Use the following GitHub role trust policy,
substituting the AWS account, repository and deployment branch if different.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": {"Federated": "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com"},
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {"StringEquals": {
      "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      "token.actions.githubusercontent.com:sub": "repo:snaphomz/hoaintel:ref:refs/heads/main"
    }}
  }]
}
```

The GitHub role only needs `sts:AssumeRole` on the target bootstrap roles. In the
role ARN `arn:aws:iam::<account-id>:role/cdk-hnb659fds-<purpose>-role-<account-id>-<region>`,
allow the four explicit purposes `deploy`, `file-publishing`, `image-publishing`
and `lookup`. The bootstrap deploy role passes the CloudFormation execution
role. Keep secrets and direct resource management out of the GitHub role.
Protect the deployment branch.

Set repository variables `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`,
`RENDER_SERVICE_ID` and `RENDER_ORIGIN`. Set repository secret
`RENDER_API_KEY` to a Render credential authorized to update the static site's
build variable, trigger deployments and read their status.

## Model secrets

An operator with `ssm:PutParameter` on the two exact parameter ARNs can create
them with the following terminal commands. The prompt hides each key and
passes it through stdin. The worker already requests decryption. With a
customer-managed KMS key, grant the operator encryption and the worker
`kms:Decrypt`. These commands use the default SSM key.

```bash
set -o pipefail
for parameter in /hoaintel/openai-key /hoaintel/anthropic-key; do
  python3 -c 'import getpass,json,sys
name=sys.argv[1]
value=getpass.getpass(name+": ")
if not value.strip(): sys.exit("Empty key")
print(json.dumps(dict(Name=name, Value=value, Type="SecureString")))' "$parameter" |
    aws ssm put-parameter --region "$AWS_REGION" --cli-input-json file:///dev/stdin || break
done
```

## Deploy and verify after approval

```bash
gh workflow run deploy.yml --ref main -f live_llm=false
```

[Validation](.github/workflows/validate.yml) runs on pushes and pull requests
and is reused by the [manual deploy](.github/workflows/deploy.yml). The deploy
uses GitHub OIDC to deploy CDK, checks the API, publishes the same validated
commit to Render and waits for it to go live. Its default browser smoke verifies
Render, API Gateway, job isolation and direct S3 upload with a synthetic PDF.
It intercepts the seal request to avoid model calls. Select `live_llm=true` to
explicitly test the entire deployed flow against paid providers.

For an approved manual backend-only deployment:

```bash
export HOAINTEL_DEMO_MODE=1
export HOAINTEL_PUBLIC_ORIGIN=https://your-site.onrender.com
export BUILDX_NO_DEFAULT_ATTESTATIONS=1
npm run infra:deploy -- --outputs-file infra/cdk.out/mvp-outputs.json
```

To manually verify the full flow on an already deployed MVP:

```bash
npx playwright install chromium
HOAINTEL_PUBLIC_ORIGIN=https://your-site.onrender.com \
HOAINTEL_API_URL=https://your-api.execute-api.us-east-1.amazonaws.com \
HOAINTEL_LIVE_LLM=true npx tsx scripts/deployed-smoke.ts
```

## Anonymous demo limits

- A random job ID and independent job credential protect the review. The
  credential stays in the tab's session storage. A reload can resume the job.
  A shared job URL alone grants no access, and losing the session generally
  means losing access. Anyone holding the credential can act on that job.
- The upload cap is eight PDFs per packet, 12 MiB and 400 pages per PDF. Signed
  uploads last 15 minutes and signed downloads last five minutes. S3 expires
  job data asynchronously under the configured lifecycle policy.
- API Gateway throttles at 10 requests per second with a burst of 20. The
  application allocates 12 upload sessions and four review starts per fixed
  UTC hour across all visitors. Lambda reserves two workers. Concurrent
  seals may consume a review slot before their conditional write succeeds.
- Anonymous callers can exhaust the shared quota or replay a signed upload
  before expiry. CORS is a browser control. Review retries are disabled in
  demo mode. These controls limit usage without capping total spend.
