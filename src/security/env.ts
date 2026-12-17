const SENSITIVE_ENV_PATTERNS = [
  /_API_KEY$/i,
  /_API_TOKEN$/i,
  /_SECRET$/i,
  /_SECRET_KEY$/i,
  /_ACCESS_KEY$/i,
  /_PRIVATE_KEY$/i,
  /_TOKEN$/i,
  /_PASSWORD$/i,
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
  /^GEMINI_/i,
  /^GOOGLE_API_KEY$/i,
  /^OPENROUTER_/i,
  /^DEEPSEEK_/i,
  /^GROQ_/i,
  /^XAI_/i,
  /^TOGETHER_/i,
  /^ANVIL_AUTH_/i,
  /^ANVIL_.*OAUTH/i,
  /^AWS_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^DATABASE_URL$/i,
];

/**
 * Scrubs sensitive API keys, tokens, and cloud secrets before spawning untrusted
 * shell commands or stdio MCP servers, while allowing explicitly configured overrides.
 */
export function scrubChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  explicitOverrides?: Record<string, string>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    const isSensitive = SENSITIVE_ENV_PATTERNS.some((re) => re.test(key));
    if (!isSensitive) {
      clean[key] = val;
    }
  }
  if (explicitOverrides) {
    Object.assign(clean, explicitOverrides);
  }
  return clean;
}
