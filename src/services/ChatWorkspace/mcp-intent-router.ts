export interface McpIntentRouterInput {
  message: string;
  mcpEnabled: boolean;
  previousAssistantUsedTools?: boolean;
  hasPendingApproval?: boolean;
  hasProjectContext?: boolean;
}

export interface McpIntentDecision {
  useMcp: boolean;
  reason: string;
}

const DIRECT_MCP_TOOL_PATTERN =
  /\b(search_projects|get_project|create_project|update_project|search_tasks|get_task|create_task|update_task|search_files|get_folders|create_folder|get_languages|get_translations|set_translations|search_users|extract_cad_summary|list_project_quotations|get_quotation_detail|search_material_catalog|get_project_cost_config|create_quotation_draft|import_quotation_items)\b/;

const EXPLICIT_SYSTEM_TRIGGER_PATTERN =
  /\b(mcp|myoffice|my office|constructoroffice|workspace|trong he thong|he thong noi bo|trong app|trong phan mem|du lieu noi bo|database|csdl)\b/;

const WORKSPACE_LOOKUP_ACTION_PATTERN =
  /\b(tim|xem|liet ke|danh sach|tao|cap nhat|sua|chinh sua|doi|xoa|co bao nhieu|kiem tra|search|list|get|create|update|find|show|count|check|upload)\b/;

const PROJECT_DOMAIN_PATTERN =
  /\b(du an|projects?|cong trinh|tien do du an|ngan sach du an|ma du an)\b/;

const CODING_STACK_PATTERN =
  /\b(react|vue|angular|next\.?js|nest\.?js|node\.?js|python|java|spring|flutter|django|laravel|golang|rust|typescript|javascript|html|css|vite|express|tailwind|c#|\.net)\b/;

const GENERAL_TUTORIAL_OR_THEORY_PATTERN =
  /\b(huong dan|cach tao|cach lam|tutorial|how to|guide|khai niem|dinh nghia|what is|define|explain|giai thich|la gi)\b/;

const WORKSPACE_RECORD_CUE_PATTERN =
  /\b(id|so \d+|#\d+|ma du an|tien do|ngan sach|danh sach|liet ke|hien tai|cua toi|cua minh|trong he thong|myoffice|workspace)\b/;

const TASK_DOMAIN_PATTERN =
  /\b(cong viec|dau viec|tasks?|subtasks?|epics?|story points?|user story|nghiem thu|giao viec|viec can lam|to-?do|in_progress|in_review)\b/;

const STORY_KEYWORD_PATTERN = /\bstory\b/;
const CREATIVE_STORY_PATTERN =
  /\b(write|tell|short|bedtime|fiction|love|funny|scary|horror|fairy)\s+(a\s+|me\s+a\s+)?story\b/;

const FOLDER_DOCUMENT_DOMAIN_PATTERN =
  /\b(thu muc|folders?|tai lieu|ban ve|ho so|tep tin)\b/;

const FILE_KEYWORD_PATTERN = /\bfiles?\b/;
const CODE_FILE_THEORY_PATTERN =
  /\b(la gi|what is|explain|giai thich|package\.json|tsconfig|dockerfile|gitignore|\.env)\b/;

const USER_TEAM_DOMAIN_PATTERN =
  /\b(nhan su|nhan vien|thanh vien|danh sach user|tim user|search user|list users?|nguoi phu trach|assignee)\b/;

const QUOTATION_BOQ_DOMAIN_PATTERN =
  /\b(bao gia|phu luc|phat sinh|boq|dwg|dxf|boc tach|du toan|quotations?|addend(um|a)|variations?|variation orders?|danh muc vat tu|vat lieu|material catalog|cost config)\b/;

const APP_LOCALIZATION_DOMAIN_PATTERN =
  /\b(ban dich he thong|ngon ngu he thong|translation keys?|translations|company languages?|i18n|ngon ngu ung dung|ngon ngu app)\b/;

const FOLLOWUP_CONTINUITY_PATTERN =
  /\b(chi tiet|xem them|xem lai|cai so|muc so|dong so|so \d+|#\d+|tao them|them \d+|cap nhat|sua lai|chinh sua|doi ten|doi trang thai|chuyen trang thai|lam luon|thuc hien luon|duyet|xac nhan|tiep tuc|tiep theo|trang sau|trang \d+|loc theo|sap xep|cai do|cai nay|cai dau tien|cai thu|show details?|more details?|details? of|see more|list more|next page|page \d+|item \d+|update it|edit it|rename it|change its?|create it|create \d+ more|add another|do it|go ahead|proceed|continue|approve it|confirm it|that one|this one|the first one|filter by|sort by)\b/;

const GENERAL_TOPIC_SWITCH_PATTERN =
  /(^\s*\d+\s*[-+*/x]\s*\d+|\b(ban biet .* chu|gioi thieu ve|dich .* sang tieng|translate .* to |viet email|giai thich .* la gi)\b)/;

const OPENROUTER_WEB_SEARCH_PATTERN =
  /\b(cong ty|doanh nghiep|tap doan|tim kiem|tra cuu|thong tin|dia chi|website|trang web|so dien thoai|hotline|ma so thue|gia|bao nhieu tien|ty gia|tin tuc|thoi su|hom nay|hien nay|hien tai|moi nhat|gan day|la ai|o dau|thoi tiet|review|danh gia|search|lookup|latest|news|price|today|current|weather|who is|where is|company|official site|address)\b/;

const MAX_FOLLOWUP_LENGTH = 140;

export function normalizeIntentText(text: string): string {
  return text
    .toLowerCase()
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function shouldUseOpenRouterWebSearch(message: string): boolean {
  const normalized = normalizeIntentText(message ?? "");
  return Boolean(normalized) && OPENROUTER_WEB_SEARCH_PATTERN.test(normalized);
}

function isGeneralProjectTheoryOrCodingTutorial(normalized: string): boolean {
  if (WORKSPACE_RECORD_CUE_PATTERN.test(normalized)) {
    return false;
  }
  if (CODING_STACK_PATTERN.test(normalized)) {
    return true;
  }
  if (GENERAL_TUTORIAL_OR_THEORY_PATTERN.test(normalized)) {
    return true;
  }
  return false;
}

export function shouldAttachMcpTools(
  input: McpIntentRouterInput,
): McpIntentDecision {
  if (!input.mcpEnabled) {
    return { useMcp: false, reason: "mcp_disabled" };
  }

  if (input.hasProjectContext) {
    return { useMcp: true, reason: "explicit_project_context" };
  }

  const normalized = normalizeIntentText(input.message ?? "");
  if (!normalized) {
    return { useMcp: false, reason: "empty_message" };
  }

  if (DIRECT_MCP_TOOL_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "explicit_tool_name" };
  }

  if (EXPLICIT_SYSTEM_TRIGGER_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "explicit_system_trigger" };
  }

  if (QUOTATION_BOQ_DOMAIN_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "domain_quotations" };
  }

  if (
    PROJECT_DOMAIN_PATTERN.test(normalized) &&
    !isGeneralProjectTheoryOrCodingTutorial(normalized)
  ) {
    return { useMcp: true, reason: "domain_projects" };
  }

  if (
    TASK_DOMAIN_PATTERN.test(normalized) ||
    (STORY_KEYWORD_PATTERN.test(normalized) &&
      !CREATIVE_STORY_PATTERN.test(normalized))
  ) {
    return { useMcp: true, reason: "domain_tasks" };
  }

  if (FOLDER_DOCUMENT_DOMAIN_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "domain_files_folders" };
  }

  if (
    FILE_KEYWORD_PATTERN.test(normalized) &&
    WORKSPACE_LOOKUP_ACTION_PATTERN.test(normalized) &&
    !CODE_FILE_THEORY_PATTERN.test(normalized)
  ) {
    return { useMcp: true, reason: "domain_files_lookup" };
  }

  if (USER_TEAM_DOMAIN_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "domain_users" };
  }

  if (APP_LOCALIZATION_DOMAIN_PATTERN.test(normalized)) {
    return { useMcp: true, reason: "domain_translations" };
  }

  if (
    (input.previousAssistantUsedTools || input.hasPendingApproval) &&
    normalized.length <= MAX_FOLLOWUP_LENGTH &&
    FOLLOWUP_CONTINUITY_PATTERN.test(normalized) &&
    !GENERAL_TOPIC_SWITCH_PATTERN.test(normalized)
  ) {
    return { useMcp: true, reason: "followup_continuity" };
  }

  return { useMcp: false, reason: "general_no_tool" };
}
