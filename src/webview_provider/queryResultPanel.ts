import {
  CancellationToken,
  ColorThemeKind,
  commands,
  env,
  ProgressLocation,
  Range,
  Uri,
  ViewColumn,
  Webview,
  WebviewOptions,
  WebviewView,
  WebviewViewResolveContext,
  window,
  workspace,
} from "vscode";

import {
  DBTTerminal,
  ExecuteSQLError,
  ExecuteSQLResult,
  QueryExecution,
} from "@altimateai/dbt-integration";
import { inject } from "inversify";
import { PythonException } from "python-bridge";
import { AltimateRequest } from "../altimate";
import { DBTProjectContainer } from "../dbt_client/dbtProjectContainer";
import { AltimateAuthService } from "../services/altimateAuthService";
import { CteParser } from "../services/cteParser";
import { QueryManifestService } from "../services/queryManifestService";
import { SharedStateService } from "../services/sharedStateService";
import { UsersService } from "../services/usersService";
import { TelemetryService } from "../telemetry";
import { TelemetryEvents } from "../telemetry/events";
import {
  extendErrorWithSupportLinks,
  getFormattedDateTime,
  getStringSizeInMb,
} from "../utils";
import {
  AltimateWebviewProvider,
  SendMessageProps,
  SharedStateEventEmitterProps,
} from "./altimateWebviewProvider";
import path = require("path");

interface JsonObj {
  [key: string]: string | number | undefined;
}

enum QueryPanelViewType {
  DEFAULT,
  OPEN_RESULTS_IN_TAB,
  OPEN_RESULTS_FROM_HISTORY_BOOKMARKS,
}

enum OutboundCommand {
  RenderQuery = "renderQuery",
  RenderLoading = "renderLoading",
  RenderError = "renderError",
  InjectConfig = "injectConfig",
  ResetState = "resetState",
  GetContext = "getContext",
}

interface RenderQuery {
  columnNames: string[];
  columnTypes: string[];
  rows: JsonObj[];
  raw_sql: string;
  compiled_sql: string;
}

interface RenderError {
  error: any;
  raw_sql: string;
  compiled_sql: string;
}

interface InjectConfig {
  limit?: number;
  darkMode: boolean;
  aiEnabled: boolean;
}

enum InboundCommand {
  CollectQueryResultsDebugInfo = "collectQueryResultsDebugInfo",
  Info = "info",
  Error = "error",
  UpdateConfig = "updateConfig",
  OpenUrl = "openUrl",
  GetSummary = "getSummary",
  CancelQuery = "cancelQuery",
  SetContext = "setContext",
  GetQueryPanelContext = "getQueryPanelContext",
  GetQueryHistory = "getQueryHistory",
  ExecuteQuery = "executeQuery",
  ExecuteQueryFromActiveWindow = "executeQueryFromActiveWindow",
  GetQueryTabData = "getQueryTabData",
  RunAdhocQuery = "runAdhocQuery",
  ViewResultSet = "viewResultSet",
  OpenCodeInEditor = "openCodeInEditor",
  ClearQueryHistory = "clearQueryHistory",
}

interface RecInfo {
  text: string;
}

interface RecSummary {
  compiledSql: string;
}

interface RecError {
  text: string;
}

interface RecConfig {
  limit?: number;
  scale?: number;
}

interface RecOpenUrl {
  url: string;
}

interface QueryHistory {
  rawSql: string;
  compiledSql: string;
  timestamp: number;
  duration: number;
  adapter: string;
  projectName: string;
  data?: JsonObj[];
  columnNames: string[];
  columnTypes: string[];
  modelName: string;
}

export class QueryResultPanel extends AltimateWebviewProvider {
  public static readonly viewType = "dbtPowerUser.PreviewResults";
  protected viewPath = "/query-panel";
  protected panelDescription = "Query results panel";
  private _queryTabData: any;
  private _bottomPanel: WebviewView | undefined;

  private queryExecution?: QueryExecution;
  private incomingMessages: SendMessageProps[] = [];

  // stored only for current session, if user reloads or opens new workspace, this will be reset
  private _queryHistory: QueryHistory[] = [];

  public constructor(
    protected dbtProjectContainer: DBTProjectContainer,
    protected telemetry: TelemetryService,
    private altimate: AltimateRequest,
    private eventEmitterService: SharedStateService,
    @inject("DBTTerminal")
    protected dbtTerminal: DBTTerminal,
    protected queryManifestService: QueryManifestService,
    protected usersService: UsersService,
    protected altimateAuthService: AltimateAuthService,
  ) {
    super(
      dbtProjectContainer,
      altimate,
      telemetry,
      eventEmitterService,
      dbtTerminal,
      queryManifestService,
      usersService,
      altimateAuthService,
    );
    this._disposables.push(
      window.onDidChangeActiveTextEditor(() => {
        // to reset the limit on editor change
        this.sendUpdatedContextToWebview();
      }),
      workspace.onDidChangeConfiguration(
        (e) => {
          if (e.affectsConfiguration("dbt.disableQueryHistory")) {
            if (this._panel) {
              this.renderWebviewView(this._panel.webview);
            }
          }
          if (e.affectsConfiguration("dbt.enableNotebooks")) {
            this.updateEnableNotebooksInContext();
            const event = workspace
              .getConfiguration("dbt")
              .get<boolean>("enableNotebooks", false)
              ? "NotebooksEnabled"
              : "NotebooksDisabled";
            this.telemetry.sendTelemetryEvent(event);
          }
        },
        this,
        this._disposables,
      ),
    );

    this.updateEnableNotebooksInContext();
    this._disposables.push(
      commands.registerCommand(
        "dbtPowerUser.collectQueryResultsDebugInfo",
        () => this.collectQueryResultsDebugInfo(),
      ),
      this,
    );
  }

  private async sendUpdatedContextToWebview() {
    const perspectiveTheme = workspace
      .getConfiguration("dbt")
      .get("perspectiveTheme", "Vintage");
    const queryHistoryDisabled = workspace
      .getConfiguration("dbt")
      .get("disableQueryHistory", false);

    const limit = workspace.getConfiguration("dbt").get<number>("queryLimit");
    const maxRowCountPerPage = workspace
      .getConfiguration("dbt")
      .get<number>("maxRowCountPerPage", 100);
    if (this._panel) {
      await this._panel.webview.postMessage({
        command: OutboundCommand.GetContext,
        limit,
        maxRowCountPerPage,
        perspectiveTheme,
        queryHistoryDisabled,
        activeEditor: {
          query: window.activeTextEditor?.document.getText(),
          filepath: window.activeTextEditor?.document.uri.fsPath,
        },
      });
    }
  }

  private collectQueryResultsDebugInfo() {
    console.log("Collecting query results debug info");
    this._panel?.webview?.postMessage({
      command: "collectQueryResultsDebugInfo",
    });
  }

  private updateEnableNotebooksInContext() {
    // Setting this here to access it in package.json for enabling new file command
    commands.executeCommand(
      "setContext",
      "dbt.enableNotebooks",
      workspace.getConfiguration("dbt").get<boolean>("enableNotebooks", false),
    );
  }

  private async createQueryResultsPanelVirtualDocument(editorName: string) {
    this.isWebviewReady = false;
    const webviewPanel = window.createWebviewPanel(
      QueryResultPanel.viewType,
      editorName + "_" + getFormattedDateTime(),
      {
        viewColumn: ViewColumn.Active,
      },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    this._panel = webviewPanel;
    this._webview = webviewPanel.webview;
    this.renderWebviewView(webviewPanel.webview);
    this.setupWebviewHooks();
    await this.checkIfWebviewReady();
  }

  private updateViewTypeToWebview(viewType: QueryPanelViewType) {
    this.sendResponseToWebview({
      command: "updateViewType",
      data: { type: viewType },
    });
  }

  protected async onEvent({ command, payload }: SharedStateEventEmitterProps) {
    switch (command) {
      case "executeQuery":
        this.executeQuery(
          payload.query as string,
          payload.fn as Promise<QueryExecution>,
          payload.projectName as string,
          payload.limit as number,
        );
        break;
      case "queryResultTab:render":
        this.dbtTerminal.debug(
          "queryResultTab:render",
          "rendering query result tab",
          payload,
        );
        this._queryTabData = payload.queryTabData;
        this.createQueryResultsPanelVirtualDocument("Query results");
        this.updateViewTypeToWebview(QueryPanelViewType.OPEN_RESULTS_IN_TAB);
        this.sendQueryTabViewEvent();
        break;
      default:
        super.onEvent({ command, payload });
    }
  }

  public async resolveWebviewView(
    panel: WebviewView,
    context: WebviewViewResolveContext,
    _token: CancellationToken,
  ) {
    this.updateViewTypeToWebview(QueryPanelViewType.DEFAULT);
    this._panel = panel;
    this._bottomPanel = panel;
    this._webview = panel.webview;
    this.bindWebviewOptions(context);
    this.renderWebviewView(panel.webview);
    this.setupWebviewHooks();
    this.transmitConfig();
    _token.onCancellationRequested(async () => {
      await this.transmitReset();
    });
    this.sendQueryPanelViewEvent();
    this._panel.onDidChangeVisibility(this.sendQueryPanelViewEvent);
  }

  /** Sets options, note that retainContextWhen hidden is set on registration */
  private bindWebviewOptions(context: WebviewViewResolveContext) {
    if (!this._panel) {
      return;
    }
    this._panel.title = "Query Results";
    if (this.isWebviewView(this._panel)) {
      this._panel.description = "Preview dbt SQL Results";
    }
    this._panel.webview.options = <WebviewOptions>{ enableScripts: true };
  }

  private async getProject(projectName?: string) {
    if (!projectName) {
      return this.queryManifestService.getOrPickProjectFromWorkspace();
    }

    const project = this.queryManifestService.getProjectByName(projectName);
    if (!project) {
      throw new Error("Unable to find project to execute query");
    }
    return project;
  }

  private async executeIncomingQuery(message: {
    query: string;
    projectName: string;
    editorName: string;
    limit: number;
  }) {
    try {
      const isHistoryTab = Boolean(message.projectName);
      const project = await this.getProject(message.projectName);
      if (!project) {
        throw new Error("Unable to find project to execute query");
      }
      if (message.editorName) {
        await this.createQueryResultsPanelVirtualDocument(message.editorName);
      }
      this.updateViewTypeToWebview(
        QueryPanelViewType.OPEN_RESULTS_FROM_HISTORY_BOOKMARKS,
      );
      this.telemetry.sendTelemetryEvent(
        isHistoryTab ? "QueryHistoryExecuteSql" : "QueryBookmarkExecuteSql",
      );
      const destructiveRegex =
        /\b(DELETE|DROP|ALTER|UPDATE|INSERT|GRANT|REVOKE|TRUNCATE|SET)\b/i;
      if (destructiveRegex.test(message.query)) {
        const answer = await window.showWarningMessage(
          "You are running a destructive query. This might modify your data. Do you want to proceed?",
          { modal: true },
          "Yes",
        );
        if (answer !== "Yes") {
          return;
        }
      }
      if (message.limit !== undefined) {
        if (message.limit === 0) {
          const cleanQuery = message.query
            .replace(/--.*$/gm, "")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .trim()
            .toUpperCase();
          if (
            cleanQuery.startsWith("SELECT") ||
            cleanQuery.startsWith("WITH")
          ) {
            const answer = await window.showWarningMessage(
              "You are running a query without a limit. This might increase database load. Do you want to proceed?",
              { modal: true },
              "Yes",
            );
            if (answer !== "Yes") {
              return;
            }
          }
        }
        await project.executeSQLWithLimitOnQueryPanel(
          message.query,
          "",
          message.limit,
        );
      } else {
        await project.executeSQLOnQueryPanel(message.query, "");
      }
      return;
    } catch (error) {
      window.showErrorMessage(
        extendErrorWithSupportLinks((error as Error).message),
      );
      this.dbtTerminal.error(
        "ExecuteSqlError",
        "Unable to execute query",
        error,
      );
    }
  }

  private async handleOpenCodeInEditor(message: {
    code: string;
    name: string;
  }) {
    commands.executeCommand("dbtPowerUser.createSqlFile", {
      code: message?.code,
      name: message?.name,
    });
  }

  /** Primary interface for WebviewView inbound communication */
  private setupWebviewHooks() {
    this._panel!.webview.onDidReceiveMessage(
      async (message) => {
        switch (message.command) {
          // Incase of error in rendering perspective viewer query results, user can click button
          // to disable query history and retry
          case InboundCommand.ClearQueryHistory:
            this.telemetry.sendTelemetryError(
              TelemetryEvents["QueryHistory/Cleared"],
              message.error,
            );
            this._queryHistory = [];
            this.sendResponseToWebview({
              command: "response",
              data: {},
              syncRequestId: message.syncRequestId,
            });
            break;
          case InboundCommand.OpenCodeInEditor:
            this.handleOpenCodeInEditor(message);
            break;
          case InboundCommand.ViewResultSet:
            const queryHistoryData = message.queryHistory;
            this._queryTabData = {
              queryResults: {
                data: queryHistoryData.data,
                columnNames: queryHistoryData.columnNames,
                columnTypes: queryHistoryData.columnTypes,
              },
              compiledCodeMarkup: queryHistoryData.compiledSql,
              rawSql: queryHistoryData.rawSql,
              elapsedTime: {
                queryExecutionInfo: { elapsedTime: queryHistoryData.duration },
              },
            };
            this.createQueryResultsPanelVirtualDocument(
              message.editorName || "Custom query",
            );
            this.updateViewTypeToWebview(
              QueryPanelViewType.OPEN_RESULTS_IN_TAB,
            );
            break;
          case InboundCommand.RunAdhocQuery:
            commands.executeCommand("dbtPowerUser.createSqlFile", {});
            break;
          case InboundCommand.ExecuteQueryFromActiveWindow:
            await this.executeQueryFromActiveWindow(message);
            break;
          case InboundCommand.ExecuteQuery:
            await this.executeIncomingQuery(message);
            break;
          case InboundCommand.GetQueryHistory:
            this.sendResponseToWebview({
              command: "queryHistory",
              data: this._queryHistory,
            });
            break;
          case InboundCommand.GetQueryTabData:
            this.sendResponseToWebview({
              command: "response",
              data: this._queryTabData,
              syncRequestId: message.syncRequestId,
            });
            // Reset only if opening query results in a tab using "Open in Tab" button
            if (this._queryTabData) {
              // reset to bottom panel
              this._panel = this._bottomPanel;
              this._queryTabData = undefined;
            }
            break;
          case InboundCommand.GetQueryPanelContext:
            {
              await this.sendUpdatedContextToWebview();
            }
            break;
          case InboundCommand.CancelQuery:
            if (this.queryExecution) {
              this.queryExecution.cancel();
            }
            await this.transmitReset();
            break;
          case InboundCommand.Error:
            const error = message as RecError;
            window.showErrorMessage(error.text);
            break;
          case InboundCommand.Info:
            const info = message as RecInfo;
            window.withProgress(
              {
                title: info.text,
                location: ProgressLocation.Notification,
                cancellable: false,
              },
              async () => {
                await new Promise((timer) => setTimeout(timer, 3000));
              },
            );
            break;
          case InboundCommand.UpdateConfig:
            const configMessage = message as RecConfig;
            if (configMessage.limit !== undefined) {
              workspace
                .getConfiguration("dbt")
                .update("queryLimit", configMessage.limit);
            }
            if (configMessage.scale) {
              workspace
                .getConfiguration("dbt")
                .update("queryScale", configMessage.scale);
            }
            if ("perspectiveTheme" in configMessage) {
              workspace
                .getConfiguration("dbt")
                .update("perspectiveTheme", configMessage.perspectiveTheme);
            }
            break;
          case InboundCommand.OpenUrl:
            const config = message as RecOpenUrl;
            env.openExternal(Uri.parse(config.url));
            break;
          case InboundCommand.GetSummary:
            const summary = message as RecSummary;
            this.eventEmitterService.fire({
              command: "dbtPowerUser.summarizeQuery",
              payload: {
                query: summary.compiledSql,
              },
            });
            break;
          case InboundCommand.SetContext:
            this.dbtProjectContainer.setToGlobalState(
              message.key,
              message.value,
            );
            break;
          case InboundCommand.CollectQueryResultsDebugInfo:
            const data = {
              ...message,
              historyItems: this._queryHistory.length,
              historySize: JSON.stringify(this._queryHistory).length,
            };
            this.dbtTerminal.debug(
              "CollectQueryResultsDebugInfo",
              "collecting query results debug info",
              data,
            );
            this.telemetry.sendTelemetryEvent(
              "CollectQueryResultsDebugInfo",
              data,
            );
            break;
          default:
            super.handleCommand(message);
        }
      },
      this,
      this._disposables,
    );
  }

  private async executeQueryFromActiveWindow(message: { limit: number }) {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor) {
      window.showErrorMessage("No active editor found");
      return;
    }
    const project = await this.getProject();
    if (!project) {
      window.showErrorMessage(
        "Unable to find dbt project for executing query.",
      );
      return;
    }
    const modelName = path.basename(activeEditor.document.uri.fsPath, ".sql");
    let query = activeEditor.document.getText();
    const selection = activeEditor.selection;
    if (selection && !selection.isEmpty) {
      const selectionRange = new Range(
        selection.start.line,
        selection.start.character,
        selection.end.line,
        selection.end.character,
      );
      query = activeEditor.document.getText(selectionRange);
      const fullText = activeEditor.document.getText();
      const parser = new CteParser();
      const ctes = parser.findCtes(fullText);

      const selectionAnalysis = parser.parseCtesInSelection(query);
      let definedCtesInSelection: string[] = [];

      if (selectionAnalysis.ctes.length > 0) {
        if (!selectionAnalysis.mainQuery.trim()) {
          // Case: Selection is ONLY CTE definitions (e.g. "cte1 AS (...)")
          // Action: Run "SELECT * FROM last_cte"
          const lastCte =
            selectionAnalysis.ctes[selectionAnalysis.ctes.length - 1];
          query = `SELECT * FROM ${lastCte.name}`;
          // Since we replaced the query, the CTEs are no longer "defined" in it,
          // so we don't add them to definedCtesInSelection.
          // They will be picked up as dependencies from fullText.
        } else {
          // Case: Selection is CTEs + Main Query (e.g. "cte1 AS (...), select * from cte1")
          // Action: Use selection as is, but ensure it starts with WITH if needed.
          // The parser removes "WITH", so we might need to add it back if we are constructing a full query.
          // But here 'query' is the raw selection string.
          // If the user selected "cte1 AS (...), select ...", it's missing "WITH".
          // We will prepend "WITH" + dependencies later.
          // We need to mark these CTEs as defined so we don't double-define them.
          definedCtesInSelection = selectionAnalysis.ctes.map((c) =>
            c.name.toLowerCase(),
          );
        }
      }

      const dependencies = parser.resolveDependencies(query, ctes);
      const dependenciesToAdd = dependencies.filter(
        (dep) => !definedCtesInSelection.includes(dep.name.toLowerCase()),
      );

      if (dependenciesToAdd.length > 0) {
        const cteString =
          "WITH " +
          dependenciesToAdd.map((c) => `${c.name} AS (${c.body})`).join(",\n") +
          "\n";
        // If the query already starts with "WITH", we need to merge?
        // Actually, if the query is "cte1 AS (...), select ...", prepending "WITH dep AS (...)\n"
        // makes it "WITH dep AS (...)\ncte1 AS (...), select ...".
        // This is valid if there is a comma.
        // Our constructed cteString ends with "\n".
        // If the query starts with a CTE definition, it needs a comma before it if we prepend other CTEs.
        // OR, we can just let the user's selection be part of the CTE chain.

        // If the selection starts with "WITH", we should strip it to merge?
        // But 'query' is raw selection.
        // If selection is "WITH cte1 ...", and we prepend "WITH dep ...", we get double WITH.

        // Simplest approach:
        // 1. Strip "WITH" from query if present.
        // 2. Prepend "WITH " + dependencies + "," + query.
        // But query might be "SELECT ...". Then no comma.

        // Let's refine:
        let newQuery = cteString; // "WITH dep1 AS (...),\ndep2 AS (...)\n"
        let queryToAppend = query.trim();

        // Remove leading WITH from the user selection if it exists, to merge chains
        if (/^with\s+/i.test(queryToAppend)) {
          queryToAppend = queryToAppend.replace(/^with\s+/i, "");
          // Ensure we have a comma between the prepended CTEs and the user's CTEs
          newQuery = newQuery.trim() + ",\n" + queryToAppend;
        } else {
          // User selection doesn't start with WITH.
          // It could be "SELECT ..." or "cte1 AS ...".
          if (
            selectionAnalysis.ctes.length > 0 &&
            selectionAnalysis.mainQuery
          ) {
            // It starts with a CTE definition (e.g. "cte1 AS ...")
            // We need a comma.
            newQuery = newQuery.trim() + ",\n" + queryToAppend;
          } else {
            // It's likely just a SELECT or similar.
            // No comma needed between CTE block and main query.
            newQuery = newQuery + queryToAppend;
          }
        }
        query = newQuery;
      } else {
        // No dependencies to add from outside.
        // But if the selection was "cte1 AS (...), select ...", it's missing "WITH".
        if (
          selectionAnalysis.ctes.length > 0 &&
          selectionAnalysis.mainQuery &&
          !/^with\s+/i.test(query.trim())
        ) {
          query = "WITH " + query;
        }
      }
    }

    const destructiveRegex =
      /\b(DELETE|DROP|ALTER|UPDATE|INSERT|GRANT|REVOKE|TRUNCATE|SET)\b/i;
    if (destructiveRegex.test(query)) {
      const answer = await window.showWarningMessage(
        "You are running a destructive query. This might modify your data. Do you want to proceed?",
        { modal: true },
        "Yes",
      );
      if (answer !== "Yes") {
        return;
      }
    }

    if (message.limit === 0) {
      const cleanQuery = query
        .replace(/--.*$/gm, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim()
        .toUpperCase();
      if (cleanQuery.startsWith("SELECT") || cleanQuery.startsWith("WITH")) {
        const answer = await window.showWarningMessage(
          "You are running a query without a limit. This might increase database load. Do you want to proceed?",
          { modal: true },
          "Yes",
        );
        if (answer !== "Yes") {
          return;
        }
      }
    }

    this.telemetry.sendTelemetryEvent("QueryActiveWindowExecuteSql");
    await project.executeSQLWithLimitOnQueryPanel(
      query,
      modelName,
      message.limit,
    );
  }

  private sendQueryPanelViewEvent() {
    if (this._panel?.visible) {
      this.telemetry.sendTelemetryEvent("QueryPanelActive");
    }
  }

  private sendQueryTabViewEvent = () => {
    this.telemetry.sendTelemetryEvent("QueryTabActive");
  };

  /** Renders webview content */
  protected renderWebviewView(webview: Webview) {
    this._panel!.webview.html = super.getHtml(
      webview,
      this.dbtProjectContainer.extensionUri,
    );
  }

  /** Sends query result data to webview */
  private async transmitData(
    columnNames: string[],
    columnTypes: string[],
    rows: JsonObj[],
    raw_sql: string,
    compiled_sql: string,
  ) {
    const result = {
      columnNames,
      columnTypes,
      rows,
      raw_sql,
      compiled_sql,
    };
    if (this._panel) {
      await this._panel.webview.postMessage({
        command: OutboundCommand.RenderQuery,
        ...(<RenderQuery>result),
      });
    }

    return result;
  }

  /** Sends error result data to webview */
  private async transmitError(
    error: any,
    raw_sql: string,
    compiled_sql: string,
  ) {
    if (this._panel) {
      // TODO: telemetry
      await this._panel.webview.postMessage({
        command: OutboundCommand.RenderError,
        ...(<RenderError>{ ...error, raw_sql, compiled_sql }),
      });
    }
  }

  /** Sends VSCode config data to webview */
  private transmitConfig() {
    const limit = workspace.getConfiguration("dbt").get<number>("queryLimit");
    if (this._panel) {
      this._panel.webview.postMessage({
        command: OutboundCommand.InjectConfig,
        ...(<InjectConfig>{
          limit,
          darkMode: ![
            ColorThemeKind.Light,
            ColorThemeKind.HighContrastLight,
          ].includes(window.activeColorTheme.kind),
          aiEnabled: this.altimate.enabled(),
        }),
      });
    }
  }

  /** Sends VSCode render loading command to webview */
  private async transmitLoading() {
    if (this._panel) {
      if (this.isWebviewReady) {
        await this._panel.webview.postMessage({
          command: OutboundCommand.RenderLoading,
        });
        return;
      }
    }

    this.incomingMessages.push({
      command: OutboundCommand.RenderLoading,
    });
  }

  /** Sends VSCode clear state command */
  private async transmitReset() {
    if (this._panel) {
      await this._panel.webview.postMessage({
        command: OutboundCommand.ResetState,
      });
    }
  }

  /** A wrapper for {@link transmitData} which converts server
   * results interface ({@link ExecuteSQLResult}) to what the webview expects */
  private async transmitDataWrapper(
    result: ExecuteSQLResult,
    query: string,
    limit?: number,
  ) {
    const rows: JsonObj[] = [];
    // Convert compressed array format to dict[]
    for (let i = 0; i < result.table.rows.length; i++) {
      if (limit && i >= limit) {
        break;
      }
      result.table.rows[i].forEach((value: any, j: any) => {
        rows[i] = { ...rows[i], [result.table.column_names[j]]: value };
      });
    }
    return await this.transmitData(
      result.table.column_names,
      result.table.column_types,
      rows,
      query,
      result.compiled_sql,
    );
  }

  private updateQueryHistory(
    result: {
      columnNames: string[];
      columnTypes: string[];
      rows: JsonObj[];
      raw_sql: string;
      compiled_sql: string;
    },
    projectName: string,
    query: string,
    duration: number,
    modelName: string,
  ) {
    // Do not update query history if disabled
    if (workspace.getConfiguration("dbt").get("disableQueryHistory", false)) {
      return;
    }
    const project = projectName
      ? this.queryManifestService.getProjectByName(projectName) // for queries executed from history and bookmarks tab
      : this.queryManifestService.getProject(); // queries executed from main window
    if (!project) {
      this.dbtTerminal.debug(
        "updateQueryHistory",
        "skipping query history update, no project found, may be executed from query history",
      );
      return;
    }
    const queryHistoryCurrentSize = getStringSizeInMb(
      JSON.stringify(this._queryHistory),
    );
    // if current history size > 3MB, remove the oldest entry
    if (queryHistoryCurrentSize > 3) {
      this._queryHistory.pop();
      this.dbtTerminal.info(
        "updateQueryHistory",
        "Query history size exceeded 3MB, cleared oldest entry",
      );
    }
    this._queryHistory.unshift({
      rawSql: query,
      compiledSql: result.compiled_sql,
      timestamp: Date.now(),
      duration,
      adapter: project.getAdapterType(),
      projectName: project.getProjectName(),
      data: result.rows,
      columnNames: result.columnNames,
      columnTypes: result.columnTypes,
      modelName,
    });
    this._queryHistory = this._queryHistory.splice(0, 10);
  }

  /** Runs a query transmitting appropriate notifications to webview */
  public async executeQuery(
    query: string,
    queryExecutionPromise: Promise<QueryExecution>,
    projectName: string,
    limit?: number,
  ) {
    const start = Date.now();
    //using id to focus on the webview is more reliable than using the view title
    await commands.executeCommand("dbtPowerUser.PreviewResults.focus");
    if (this._panel && this.isWebviewView(this._panel)) {
      this._panel.show(); // Show the view
      this._panel.webview.postMessage({ command: "focus" }); // keyboard focus
    }
    this.transmitLoading();
    try {
      const queryExecution = (this.queryExecution =
        await queryExecutionPromise);
      const output = await queryExecution.executeQuery();
      const result = await this.transmitDataWrapper(output, query, limit);
      this.updateQueryHistory(
        result,
        projectName,
        query,
        Date.now() - start,
        output.modelName,
      );
      return result;
    } catch (exc: any) {
      if (exc instanceof PythonException) {
        if (exc.exception.type.name === "KeyboardInterrupt") {
          // query cancellation
          this.transmitReset();
          return;
        }
        window.showErrorMessage(
          "An error occured while trying to execute your query: " +
            exc.exception.message,
        );
        await this.transmitError(
          {
            error: {
              code: -1,
              message: exc.exception.message,
              data: JSON.stringify(exc.stack, null, 2),
            },
          },
          query,
          query,
        );
        return;
      }
      if (exc instanceof ExecuteSQLError) {
        window.showErrorMessage(
          "An error occured while trying to execute your query: " + exc.message,
        );
        await this.transmitError(
          {
            error: {
              code: -1,
              message: exc.message,
              data: JSON.stringify(exc.stack, null, 2),
            },
          },
          query,
          exc.compiled_sql,
        );
        return;
      }
      await this.transmitError(
        {
          error: { code: -1, message: `${exc}`, data: {} },
        },
        query,
        query,
      );
    } finally {
      this.queryExecution = undefined;
      this._panel = this._bottomPanel;
    }
  }

  protected onWebviewReady() {
    super.onWebviewReady();

    if (!this._panel) {
      return;
    }

    while (this.incomingMessages.length) {
      const message = this.incomingMessages.pop();
      if (message) {
        this.sendResponseToWebview(message);
      }
    }
  }
}
