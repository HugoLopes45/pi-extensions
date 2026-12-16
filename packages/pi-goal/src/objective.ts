type Objective = {
  objective?: string;
  constraints: string[];
  deliverables: string[];
  checks: string[];
};

type Section = "constraints" | "deliverables" | "checks";

const headers: Record<string, Section> = {
  "constraints:": "constraints",
  "deliverables:": "deliverables",
  "checks:": "checks",
};

export function validLine(value: string): boolean {
  return (
    value.length > 0 &&
    value === value.trim() &&
    Array.from(value).length <= 2000 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  );
}

export function parseObjective(input: string): Objective {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const objective = lines[0];
  if (!objective) throw new Error("Objective must not be blank.");
  const firstHeader = lines.findIndex((line) => Object.hasOwn(headers, line.toLowerCase()));
  if (firstHeader < 0) {
    if (lines.length > 32 || !lines.every(validLine))
      throw new Error("Use 1-32 printable deliverables of up to 2000 characters each.");
    return { constraints: [], deliverables: lines, checks: [] };
  }

  if (Array.from(input).length > 8000)
    throw new Error("Structured objective must not exceed 8000 characters.");

  if (firstHeader !== 1 || !validLine(objective))
    throw new Error(
      "Structured objectives require exactly one printable objective line before the sections.",
    );

  return parseSections(objective, lines);
}

function parseSections(objective: string, lines: string[]): Objective {
  const result: Objective = { objective, constraints: [], deliverables: [], checks: [] };
  const seenSections = new Set<Section>();
  let section: Section | undefined;
  for (const line of lines) {
    const name = line.toLowerCase();
    const header = Object.hasOwn(headers, name) ? headers[name] : undefined;
    if (header) {
      if (seenSections.has(header)) throw new Error(`Duplicate ${header} section.`);
      seenSections.add(header);
      section = header;
    } else if (section) addEntry(section, result[section], line.replace(/^[-*] /, ""));
  }

  for (const name of seenSections) {
    if (result[name].length === 0) throw new Error(`${name} section must not be empty.`);
  }
  if (!seenSections.has("deliverables")) result.deliverables.push(objective);
  return result;
}

function addEntry(section: Section, values: string[], value: string) {
  if (!validLine(value)) throw new Error(`Invalid ${section} entry.`);
  if (
    section === "checks" &&
    value.includes("`") &&
    (!/^`[^`]+`$/.test(value) || !value.slice(1, -1).trim())
  )
    throw new Error("Commands in checks must use one pair of enclosing backticks.");
  if (values.includes(value)) throw new Error(`Duplicate ${section} entry.`);
  if (values.length === 32) throw new Error(`${section} cannot contain more than 32 entries.`);
  values.push(value);
}
