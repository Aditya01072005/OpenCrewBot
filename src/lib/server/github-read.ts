export function githubReadIntent(text: string) {
  const required = /\bgithub\b/i.test(text) &&
    /\b(?:read|list|show|get|fetch|retrieve|find|check|verify|look up|search|inspect)\b/i.test(text) &&
    /\b(?:branch|branches|commits?|files?|repo(?:sitory)?)\b/i.test(text);
  const repository = text.match(/(?:\b(?:in|for|from|repo(?:sitory)?)\s+|\bgithub\.com\/)[`"']?([\w.-]+)\/([\w.-]+)/i);
  const branch = text.match(/\bbranch\s+[`"']?([\w./-]+)/i);
  return {
    required,
    commit: required && /\blatest commit\b/i.test(text) && repository && branch ? {
      owner: repository[1], repo: repository[2].replace(/\.$/, ""), sha: branch[1].replace(/\.$/, ""), perPage: 1,
    } : undefined,
  };
}

export function githubCommitAnswer(result: unknown, request: string, structured: boolean): string | undefined {
  if (!result || typeof result !== "object" || ("isError" in result && result.isError === true)) return;
  if (Array.isArray(result)) return githubCommitAnswer(result[0], request, structured);
  if ("structuredContent" in result) return githubCommitAnswer(result.structuredContent, request, structured);
  if ("content" in result && Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      try {
        const answer = githubCommitAnswer(JSON.parse(part.text), request, structured);
        if (answer) return answer;
      } catch { /* Ignore non-JSON content. */ }
    }
    return;
  }
  if (!("sha" in result) || typeof result.sha !== "string" || !/^[a-f0-9]{40}$/i.test(result.sha)) return;
  const commit = "commit" in result ? result.commit : undefined;
  const message = commit && typeof commit === "object" && "message" in commit && typeof commit.message === "string"
    ? commit.message : undefined;
  if (/\bcommit message\b/i.test(request) && !message) return;
  if (structured) return JSON.stringify({ sha: result.sha, message }, null, 2);
  if (/\bsha only\b/i.test(request) || !message) return result.sha;
  return `${result.sha}\n\n${message}`;
}
