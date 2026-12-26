import { assertEquals } from "jsr:@std/assert@1";
import { MESSAGES } from "./messages.ts";

const LANGUAGES = ["de", "en", "es", "fr", "hi", "ko", "zh-Hans", "zh-Hant"];
const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();

Deno.test("every message has every language, with the same placeholders", () => {
  for (const [key, { title, text }] of Object.entries(MESSAGES)) {
    for (const part of [title, text]) {
      assertEquals(Object.keys(part).sort(), LANGUAGES, key);
      for (const value of Object.values(part)) {
        assertEquals(value.trim().length > 0, true, key);
        assertEquals(placeholders(value), placeholders(part.en), `${key}: ${value}`);
      }
    }
  }
});
