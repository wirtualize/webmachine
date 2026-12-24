import { GROUPS as integer } from "./integer.mjs";
import { GROUPS as vector } from "./vector.mjs";
import { GROUPS as x87 } from "./x87.mjs";
import { GROUPS as sequence } from "./sequence.mjs";
export const GROUPS = { ...integer, ...vector, ...x87, ...sequence };
