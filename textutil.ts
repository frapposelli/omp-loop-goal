// Text helpers: the package's single object guard, secret redaction, bounded excerpting, hashing.
// Pure module (node:crypto only) so unit tests run outside omp.

import { createHash } from "node:crypto";

/** The package's single canonical plain-object guard (fields stay `unknown`). */
export function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted:key]"],
	[/\b(?:rk|pk|proj)-[A-Za-z0-9_-]{16,}\b/g, "[redacted:key]"],
	[/\bAKIA[0-9A-Z]{16}\b/g, "[redacted:aws]"],
	[/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted:github]"],
	[/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted:slack]"],
	[/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[redacted:google]"],
	[/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "bearer [redacted]"],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted:key]"],
	[
		/\b((?:api[_-]?key|apikey|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd|pwd)\s*[=:]\s*)(["']?)[^\s"',;}\]]{6,}\2/gi,
		"$1$2[redacted]",
	],
];

/** Scrub credential-shaped substrings from text before it leaves the machine. */
export function redact(text: string): string {
	let out = String(text ?? "");
	for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
	return out;
}

/** Head+tail excerpt with an omission marker; never much over maxChars. */
export function excerpt(text: string, maxChars: number): string {
	const t = String(text ?? "");
	const max = Math.max(40, Math.floor(maxChars));
	if (t.length <= max) return t;
	const headChars = Math.ceil(max * 0.6);
	const tailChars = Math.max(0, max - headChars);
	const head = t.slice(0, headChars);
	const tail = tailChars > 0 ? t.slice(t.length - tailChars) : "";
	const omitted = t.length - head.length - tail.length;
	return `${head}\n…[+${omitted} chars]…\n${tail}`;
}

/** JSON string-body cost without the surrounding quotes (what the wire pays). */
export function textCost(text: string): number {
	return JSON.stringify(String(text ?? "")).length - 2;
}

/** Shrink text until its JSON cost fits budgetChars. */
export function fitText(text: string, budgetChars: number): string {
	const t = String(text ?? "");
	if (budgetChars <= 0) return "";
	if (textCost(t) <= budgetChars) return t;
	let lo = 40;
	let hi = t.length;
	let best = "";
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate = excerpt(t, mid);
		if (textCost(candidate) <= budgetChars) {
			best = candidate;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

export function normalizeForHash(text: string): string {
	return String(text ?? "")
		.trim()
		.replace(/\s+/g, " ")
		.toLowerCase();
}


/** Short unique id for goals/loops. */
export function newId(prefix = ""): string {
	const body = createHash("sha256")
		.update(`${Date.now()}:${Math.random()}:${process.pid}`)
		.digest("hex")
		.slice(0, 10);
	return prefix ? `${prefix}-${body}` : body;
}
