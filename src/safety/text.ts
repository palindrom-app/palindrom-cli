/** Control characters and direction marks: they can erase, move or reverse what a terminal shows. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/** Makes text from a file, a server or another person safe to show on ONE line of a terminal. */
export function printable(value: string): string {
  return value.replace(UNPRINTABLE, "\uFFFD");
}
