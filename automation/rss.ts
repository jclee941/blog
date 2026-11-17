import { z } from "zod";

/** Bun.XML gives one child as an object, several as an array and an absent child as undefined. */
export const many = <T extends z.ZodType>(item: T) =>
  z.preprocess(
    (value) => (value === undefined || value === "" ? [] : Array.isArray(value) ? value : [value]),
    z.array(item),
  );
