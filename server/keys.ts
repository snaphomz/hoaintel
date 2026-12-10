// Where the model keys come from in the deployed worker.
//
// CloudFormation will not resolve an SSM SecureString dynamic reference inside a Lambda environment
// variable — the validator rejects it outright. So the parameter *name* travels in the environment
// and the value is fetched once per cold start, straight into `process.env`, where `config.ts` already
// looks (`apiKeys.anthropic()` reads at call time, not at import).
//
// The keys therefore never appear in the image, the template, the payload or the logs, and the role
// grants `GetParameter` on exactly two ARNs.
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

/** `ENV_VAR` → the variable holding its parameter name. */
const WANTED: [string, string][] = [
  ["ANTHROPIC_API_KEY", "ANTHROPIC_KEY_PARAM"],
  ["OPENAI_API_KEY", "OPENAI_KEY_PARAM"],
];

let loaded: Promise<void> | null = null;

/** Once per process. A worker with no parameter names configured does nothing and builds no client. */
export function loadModelKeys(client?: SSMClient): Promise<void> {
  loaded ??= fetch(client ?? null);
  return loaded;
}

async function fetch(provided: SSMClient | null): Promise<void> {
  let client = provided;
  for (const [envName, paramVar] of WANTED) {
    const name = process.env[paramVar];
    if (!name || process.env[envName]) continue;
    client ??= new SSMClient({ region: process.env.AWS_REGION ?? "us-east-1" });
    try {
      const found = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
      const value = found.Parameter?.Value;
      if (value) process.env[envName] = value;
    } catch (error) {
      // A missing key is not fatal here: the model call fails with a 401 and the card says so, which
      // is a better failure than refusing to start the review at all.
      console.error(JSON.stringify({ at: "keys", param: name, error: String(error) }));
    }
  }
}
