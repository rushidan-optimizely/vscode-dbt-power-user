export interface Cte {
  name: string;
  body: string;
}

export class CteParser {
  constructor() {}

  public findCtes(sql: string): Cte[] {
    // Remove comments to simplify parsing
    const cleanSql = this.removeComments(sql);
    const ctes: Cte[] = [];

    // Regex to find potential CTE definitions: identifier AS (
    // We use a global regex to find all occurrences
    const cteRegex = /([a-zA-Z0-9_]+|"[^"]+")\s+AS\s*\(/gi;

    let match;
    while ((match = cteRegex.exec(cleanSql)) !== null) {
      const name = match[1].replace(/"/g, ""); // Remove quotes if present
      const asIndex = match.index;
      const openParenIndex = asIndex + match[0].length - 1; // The last char is '('

      // Find matching closing parenthesis
      const closeParenIndex = this.findMatchingParenthesis(
        cleanSql,
        openParenIndex,
      );
      if (closeParenIndex === -1) {
        continue;
      }

      const body = sql.substring(openParenIndex + 1, closeParenIndex);
      const cleanBody = cleanSql.substring(openParenIndex + 1, closeParenIndex);

      // Validate body starts with a query keyword
      // We trim leading whitespace/newlines
      const trimmedBody = cleanBody.trim();

      // Check if it starts with a keyword
      // Keywords: SELECT, WITH, VALUES, INSERT, UPDATE, DELETE, TABLE, (
      if (
        /^(SELECT|WITH|VALUES|INSERT|UPDATE|DELETE|TABLE|\()/i.test(trimmedBody)
      ) {
        ctes.push({ name, body });
      }
    }

    return ctes;
  }

  public parseCtesInSelection(sql: string): {
    ctes: Cte[];
    mainQuery: string;
  } {
    const cleanSql = this.removeComments(sql);
    let offset = 0;

    // Remove leading WITH if present
    const withMatch = cleanSql.match(/^\s*WITH\s+/i);
    if (withMatch) {
      offset += withMatch[0].length;
    }

    // Remove leading comma if present
    const commaMatch = cleanSql.substring(offset).match(/^\s*,\s*/);
    if (commaMatch) {
      offset += commaMatch[0].length;
    }

    const result = this.parseCteLoop(
      cleanSql.substring(offset),
      sql.substring(offset),
    );
    return { ctes: result.ctes, mainQuery: result.remaining };
  }

  private parseCteLoop(
    cleanRemaining: string,
    originalRemaining: string,
  ): {
    ctes: Cte[];
    remaining: string; // Returns the remaining string (main query)
    consumedLength: number;
  } {
    const ctes: Cte[] = [];
    let totalConsumed = 0;
    let currentClean = cleanRemaining;
    let currentOriginal = originalRemaining;

    while (true) {
      // Match CTE name and AS
      // Handle quoted identifiers too? "my-cte" AS ...
      const cteStartMatch = currentClean.match(
        /^\s*(?:([a-zA-Z0-9_]+)|"([^"]+)")\s+AS\s*\(/i,
      );
      if (!cteStartMatch) {
        break;
      }

      const name = cteStartMatch[1] || cteStartMatch[2];
      const bodyStartIndex = cteStartMatch.index! + cteStartMatch[0].length;

      // Find matching closing parenthesis
      const bodyEndIndex = this.findMatchingParenthesis(
        currentClean,
        bodyStartIndex - 1,
      );
      if (bodyEndIndex === -1) {
        break; // Malformed SQL
      }

      const body = currentOriginal.substring(bodyStartIndex, bodyEndIndex);
      ctes.push({ name, body });

      // Check for comma or end of WITH block
      let nextIndex = bodyEndIndex + 1;
      const lookAhead = currentClean.substring(nextIndex);
      const commaMatch = lookAhead.match(/^\s*,/);

      if (commaMatch) {
        nextIndex += commaMatch[0].length;
        totalConsumed += nextIndex;
        currentClean = currentClean.substring(nextIndex);
        currentOriginal = currentOriginal.substring(nextIndex);
      } else {
        // End of WITH block
        totalConsumed += nextIndex;
        currentClean = currentClean.substring(nextIndex);
        currentOriginal = currentOriginal.substring(nextIndex);
        break;
      }
    }
    return {
      ctes,
      remaining: currentOriginal || "",
      consumedLength: totalConsumed,
    };
  }

  public resolveDependencies(selection: string, ctes: Cte[]): Cte[] {
    const neededCtes = new Set<string>();
    const cteMap = new Map<string, Cte>();
    ctes.forEach((c) => cteMap.set(c.name.toLowerCase(), c));

    // Helper to find references in a text
    const findRefs = (text: string) => {
      const cleanText = this.removeComments(text);
      ctes.forEach((cte) => {
        const name = cte.name;
        if (neededCtes.has(name.toLowerCase())) {
          return;
        }
        // Regex to find whole word match, case insensitive
        const escapedName = this.escapeRegExp(name);
        const regex = new RegExp(`\\b${escapedName}\\b`, "i");
        if (regex.test(cleanText)) {
          neededCtes.add(name.toLowerCase());
          // Recursively find dependencies
          findRefs(cte.body);
        }
      });
    };

    findRefs(selection);

    // Return CTEs in original order
    return ctes.filter((c) => neededCtes.has(c.name.toLowerCase()));
  }

  private escapeRegExp(string: string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  private removeComments(sql: string): string {
    // Simple comment removal (single line -- and multi line /* */)
    // Also remove Jinja blocks {{ ... }} and {% ... %} and {# ... #} to avoid matching keywords inside them
    // Also remove single-quoted strings to avoid matching keywords inside them
    // We replace with spaces to preserve indices for extracting original body
    return sql
      .replace(/--.*$/gm, (match) => " ".repeat(match.length))
      .replace(/\/\*[\s\S]*?\*\//g, (match) => " ".repeat(match.length))
      .replace(/'(?:[^']|'')*'/g, (match) => " ".repeat(match.length))
      .replace(/{{[\s\S]*?}}/g, (match) => " ".repeat(match.length))
      .replace(/{%[\s\S]*?%}/g, (match) => " ".repeat(match.length))
      .replace(/{#[\s\S]*?#}/g, (match) => " ".repeat(match.length));
  }

  private findMatchingParenthesis(text: string, openIndex: number): number {
    let balance = 1;
    let inString = false;
    let stringChar = "";

    for (let i = openIndex + 1; i < text.length; i++) {
      const char = text[i];

      if (inString) {
        if (char === stringChar) {
          // Check for escaped quote (standard SQL is '')
          if (text[i + 1] === stringChar) {
            i++; // Skip escaped quote
          } else {
            inString = false;
          }
        }
        continue;
      }

      if (char === "'" || char === '"') {
        inString = true;
        stringChar = char;
        continue;
      }

      if (char === "(") {
        balance++;
      } else if (char === ")") {
        balance--;
      }

      if (balance === 0) {
        return i;
      }
    }
    return -1;
  }
}
