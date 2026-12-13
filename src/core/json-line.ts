/**
 * One JSON value as a line. JSON.stringify leaves U+2028 and U+2029 as they are, and Node's readline ends a line
 * at each, so a message holding one (a file that tests them, say) arrived in pieces and the link dropped. Escaped,
 * they parse back the same.
 */
export const jsonLine = (value: unknown): string => JSON.stringify(value).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`) + '\n'
