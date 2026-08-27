export function parseCsv(text, options = {}) {
  const rows = [];
  const warnings = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field.replace(/\r$/, ""));
      if (row.some((value) => value !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (quoted) throw new Error("Malformed CSV: unterminated quoted field.");
  if (field !== "" || row.length) {
    row.push(field.replace(/\r$/, ""));
    if (row.some((value) => value !== "")) rows.push(row);
  }
  if (!rows.length) return { headers: [], records: [], warnings };
  const headers = rows[0];
  const records = rows.slice(1).map((values, index) => {
    if (options.repairExtraFields && values.length > headers.length) {
      const notesIndex = headers.indexOf("notes");
      const nextActionIndex = headers.indexOf("next_action");
      if (notesIndex === headers.length - 1 && nextActionIndex > -1 && nextActionIndex < notesIndex) {
        const originalFieldCount = values.length;
        values = [
          ...values.slice(0, nextActionIndex),
          values.slice(nextActionIndex, values.length - 1).join(","),
          values.at(-1)
        ];
        warnings.push({
          row_number: index + 2,
          code: "legacy_unquoted_commas_repaired",
          original_field_count: originalFieldCount,
          strategy: "Joined extra fields into next_action while preserving the final field as notes."
        });
      }
    }
    if (values.length !== headers.length) {
      throw new Error(`Malformed CSV: row ${index + 2} has ${values.length} fields; expected ${headers.length}.`);
    }
    return Object.fromEntries(headers.map((header, column) => [header, values[column]]));
  });
  return { headers, records, warnings };
}

function encode(value) {
  const text = String(value ?? "");
  if (!/[",\r\n]/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

export function stringifyCsv(headers, records) {
  const lines = [headers.map(encode).join(",")];
  for (const record of records) lines.push(headers.map((header) => encode(record[header])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

export function stringifyCsvRecord(headers, record) {
  return `${headers.map((header) => encode(record[header])).join(",")}\r\n`;
}
