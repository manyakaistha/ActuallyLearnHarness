export const DEFAULT_WISPR_FLOW_MCP_URL = "https://api.wisprflow.ai/connect/mcp";

export interface WisprToolInfo {
  name: string;
  description?: string;
}

export interface WisprFlowStatus {
  connected: boolean;
  connecting: boolean;
  serverUrl: string;
  expiresAt: string | null;
  hasRefreshToken: boolean;
  tools: WisprToolInfo[];
  lastCheckedAt: string | null;
  error: string | null;
}

export interface WisprFolder {
  id: string;
  name: string;
  noteCount?: number;
  shared?: boolean;
}

export interface WisprNoteSummary {
  id: string;
  title: string;
  folderId?: string;
  folderName?: string;
  createdAt?: string;
  updatedAt?: string;
  kind?: "meeting" | "scratchpad" | "note" | "other";
  snippet?: string;
}

export interface WisprNoteDetail extends WisprNoteSummary {
  summary?: string;
  notes?: string;
  actionItems?: string[];
  transcript?: string;
  rawText?: string;
}

export interface WisprImportRequest {
  noteIds?: string[];
  folderIds?: string[];
  includeTranscript?: boolean;
  courseId?: string;
  chatId?: string;
}

export interface WisprImportedSource {
  noteId: string;
  title: string;
  folderName?: string;
  filePath: string;
  displayPath: string;
  sourceId: string;
  includedTranscript: boolean;
  updated: boolean;
}

export interface WisprImportError {
  noteId?: string;
  folderId?: string;
  title?: string;
  message: string;
}

export interface WisprImportResult {
  imported: WisprImportedSource[];
  errors: WisprImportError[];
}
