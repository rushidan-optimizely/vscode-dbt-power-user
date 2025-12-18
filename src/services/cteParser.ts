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

    return this.parseCteLoop(cleanSql.substring(withMatch[0].length)).ctes;
  }

  public parseCtesInSelection(sql: string): {
    ctes: Cte[];
    mainQuery: string;
  } {
    let cleanSql = this.removeComments(sql);
    // Remove leading WITH if present
    cleanSql = cleanSql.replace(/^\s*WITH\s+/i, "");
    // Remove leading comma if present (e.g. if user selected ", cte AS...")
    cleanSql = cleanSql.replace(/^\s*,\s*/, "");
    const result = this.parseCteLoop(cleanSql);
    return { ctes: result.ctes, mainQuery: result.remaining };
  }

  private parseCteLoop(remaining: string): {
    ctes: Cte[];
    remaining: string; // Returns the remaining string (main query)
  } {
    const ctes: Cte[] = [];
    while (true) {
      // Match CTE name and AS
      // Handle quoted identifiers too? "my-cte" AS ...
      const cteStartMatch = remaining.match(
        /^\s*(?:([a-zA-Z0-9_]+)|"([^"]+)")\s+AS\s*\(/i,
      );
      if (!cteStartMatch) {
        break;
      }

      const name = cteStartMatch[1] || cteStartMatch[2];
      const bodyStartIndex = cteStartMatch.index! + cteStartMatch[0].length;

      // Find matching closing parenthesis
      const bodyEndIndex = this.findMatchingParenthesis(
        remaining,
        bodyStartIndex - 1,
      );
      if (bodyEndIndex === -1) {
        break; // Malformed SQL
      }

      const body = remaining.substring(bodyStartIndex, bodyEndIndex);
      ctes.push({ name, body });

      // Check for comma or end of WITH block
      remaining = remaining.substring(bodyEndIndex + 1).trim();
      if (remaining.startsWith(",")) {
        remaining = remaining.substring(1).trim();
      } else {
        // End of WITH block
        break;
      }
    }
    return { ctes, remaining: remaining || "" }; // Ensure remaining is string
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
    // This is naive and might break if comments are inside strings, but sufficient for finding WITH block structure
    return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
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
