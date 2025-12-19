import { readFileSync } from "fs";
import {
  Disposable,
  Event,
  EventEmitter,
  ProgressLocation,
  TextDocumentChangeEvent,
  TextDocumentContentProvider,
  Uri,
  window,
  workspace,
} from "vscode";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { CteParser } from "../services/cteParser";
import { TelemetryService } from "../telemetry";
import path = require("path");

export class SqlPreviewContentProvider
  implements TextDocumentContentProvider, Disposable
{
  static readonly SCHEME = "query-preview";

  private _onDidChange = new EventEmitter<Uri>();
  private compilationDocs = new Map<string, Uri>();
  private subscriptions: Disposable[] = [];
  private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
  private cteParser = new CteParser();

  constructor(
    private dbtProjectContainer: DBTProjectContainer,
    private telemetry: TelemetryService,
  ) {
    // Register a single global listener for all document changes
    this.subscriptions.push(
      workspace.onDidChangeTextDocument((e: TextDocumentChangeEvent) => {
        this.handleDocumentChange(e.document.uri);
      }),
    );

    // Register listener for selection changes
    this.subscriptions.push(
      window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor.document.uri.scheme === "file") {
          this.handleDocumentChange(e.textEditor.document.uri);
        }
      }),
    );

    // Clean up when editors are closed, not when text documents are closed
    // This prevents premature cleanup during document lifecycle events
    this.subscriptions.push(
      window.onDidChangeVisibleTextEditors(() => {
        // Get all visible preview document URIs
        const visiblePreviewUris = new Set(
          window.visibleTextEditors
            .filter(
              (editor) =>
                editor.document.uri.scheme === SqlPreviewContentProvider.SCHEME,
            )
            .map((editor) => editor.document.uri.toString()),
        );

        // Remove documents that are no longer visible
        for (const [uriString] of this.compilationDocs.entries()) {
          if (!visiblePreviewUris.has(uriString)) {
            this.compilationDocs.delete(uriString);
            const timer = this.debounceTimers.get(uriString);
            if (timer) {
              clearTimeout(timer);
              this.debounceTimers.delete(uriString);
            }
          }
        }
      }),
    );
  }

  private handleDocumentChange(uri: Uri) {
    const fileUriString = uri.toString();
    for (const [
      previewUriString,
      previewUri,
    ] of this.compilationDocs.entries()) {
      const actualFileUri = previewUri.with({ scheme: "file" });
      if (actualFileUri.toString() === fileUriString) {
        // Debounce the update
        const existingTimer = this.debounceTimers.get(previewUriString);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          this._onDidChange.fire(previewUri);
          this.debounceTimers.delete(previewUriString);
        }, 500);
        this.debounceTimers.set(previewUriString, timer);
        break;
      }
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  get onDidChange(): Event<Uri> {
    return this._onDidChange.event;
  }

  provideTextDocumentContent(uri: Uri): string | Thenable<string> {
    const uriString = uri.toString();
    // Track this preview document for change detection
    this.compilationDocs.set(uriString, uri);
    return window.withProgress(
      {
        location: ProgressLocation.Notification,
        title: "Compiling dbt model...",
        cancellable: false,
      },
      async () => await this.requestCompilation(uri),
    );
  }

  private async requestCompilation(uri: Uri) {
    try {
      const fsPath = decodeURI(uri.fsPath);
      const modelName = path.basename(fsPath, ".sql");

      // Read from the active document if available, otherwise fall back to file
      const actualFileUri = uri.with({ scheme: "file" });
      const document = workspace.textDocuments.find(
        (doc) => doc.uri.toString() === actualFileUri.toString(),
      );

      let query = "";
      if (document) {
        // Check for selection in the active editor if it matches this document
        const activeEditor = window.activeTextEditor;
        if (
          activeEditor &&
          activeEditor.document.uri.toString() === actualFileUri.toString() &&
          !activeEditor.selection.isEmpty
        ) {
          const selection = activeEditor.document.getText(
            activeEditor.selection,
          );
          const fullText = activeEditor.document.getText();

          // Use CteParser to resolve dependencies
          const ctes = this.cteParser.findCtes(fullText);
          const dependencies = this.cteParser.resolveDependencies(
            selection,
            ctes,
          );

          // Construct the query
          if (dependencies.length > 0) {
            query =
              "WITH " +
              dependencies
                .map((cte) => `${cte.name} AS (${cte.body})`)
                .join(",\n") +
              "\n" +
              selection;
          } else {
            query = selection;
          }
        } else {
          query = document.getText();
        }
      } else {
        query = readFileSync(fsPath, "utf8");
      }

      const project = this.dbtProjectContainer.findDBTProject(Uri.file(fsPath));
      if (project === undefined) {
        this.telemetry.sendTelemetryError("sqlPreviewNotLoadingError");
        return "Still loading dbt project, please try again later...";
      }
      this.telemetry.sendTelemetryEvent("requestCompilation");
      await project.refreshProjectConfig();
      return await project.unsafeCompileQuery(query, modelName);
    } catch (error: any) {
      const errorMessage = (error as Error).message;
      window.showErrorMessage(`Error while compiling: ${errorMessage}`);
      return errorMessage;
    }
  }
}
