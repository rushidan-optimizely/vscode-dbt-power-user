export interface Cte {
  name: string;
  body: string;
}

export class CteParser {
  constructor() {}

  public findCtes(sql: string): Cte[] {
    // Remove comments to simplify parsing
    const cleanSql = this.removeComments(sql);

    // Find the WITH clause
    const withMatch = cleanSql.match(/^\s*WITH\s+/i);
    if (!withMatch) {
      return [];
    }

    return this.parseCteLoop(
      cleanSql.substring(withMatch[0].length),
      sql.substring(withMatch[0].length),
    ).ctes;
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
  } {
    const ctes: Cte[] = [];
    while (true) {
      // Match CTE name and AS
      // Handle quoted identifiers too? "my-cte" AS ...
      const cteStartMatch = cleanRemaining.match(
        /^\s*(?:([a-zA-Z0-9_]+)|"([^"]+)")\s+AS\s*\(/i,
      );
      if (!cteStartMatch) {
        break;
      }

      const name = cteStartMatch[1] || cteStartMatch[2];
      const bodyStartIndex = cteStartMatch.index! + cteStartMatch[0].length;

      // Find matching closing parenthesis
      const bodyEndIndex = this.findMatchingParenthesis(
        cleanRemaining,
        bodyStartIndex - 1,
      );
      if (bodyEndIndex === -1) {
        break; // Malformed SQL
      }

      const body = originalRemaining.substring(bodyStartIndex, bodyEndIndex);
      ctes.push({ name, body });

      // Check for comma or end of WITH block
      let nextIndex = bodyEndIndex + 1;
      const lookAhead = cleanRemaining.substring(nextIndex);
      const commaMatch = lookAhead.match(/^\s*,/);

      if (commaMatch) {
        nextIndex += commaMatch[0].length;
        cleanRemaining = cleanRemaining.substring(nextIndex);
        originalRemaining = originalRemaining.substring(nextIndex);
      } else {
        // End of WITH block
        cleanRemaining = cleanRemaining.substring(nextIndex);
        originalRemaining = originalRemaining.substring(nextIndex);
        break;
      }
    }
    return { ctes, remaining: originalRemaining || "" };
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
    // We replace with spaces to preserve indices for extracting original body
    return sql
      .replace(/--.*$/gm, (match) => " ".repeat(match.length))
      .replace(/\/\*[\s\S]*?\*\//g, (match) => " ".repeat(match.length))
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
