import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { WorkerError } from "./http";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: true,
  allowBooleanAttributes: true,
  removeNSPrefix: false,
});

/** Parse XML string into JS object matching Bun.XML conventions (`@attr`, `#text`, string values). */
export function parseXml(xml: string): unknown {
  if (!xml.trim()) {
    throw new WorkerError("invalid-external-data", false, "Empty XML document");
  }
  try {
    return parser.parse(xml) as unknown;
  } catch (error) {
    throw new WorkerError(
      "invalid-external-data",
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** XML gives one child as an object, several as an array and an absent child as undefined or "". */
export const many = <T extends z.ZodType>(item: T) =>
  z.preprocess(
    (value) => (value === undefined || value === "" ? [] : Array.isArray(value) ? value : [value]),
    z.array(item),
  );
