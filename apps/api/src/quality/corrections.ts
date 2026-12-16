/** Explicit commit links only. These nominate a review for human labelling and never assert a defect. */
export function correctionLink(message: string, sha: string) {
  if (!/^[a-f0-9]{40}$/i.test(sha)) return null;
  const match = /^(This reverts commit |(?:Hotfix|Fixes|Reverts):[ \t]+)([0-9a-f]{40})(?:[.,]?|, reversing.*)[ \t]*$/im.exec(message.slice(0, 8192));
  if (!match || !match[1] || !match[2] || match[2].toLowerCase() === sha.toLowerCase()) return null;
  return { original: match[2].toLowerCase(), sha: sha.toLowerCase(), kind: /revert/i.test(match[1]) ? "revert" as const : "fix" as const };
}
