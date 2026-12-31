import type { ProjectProfileCode } from "./IProjectQuotationService";
import type {
  ProjectFinancialPermissions,
  ProjectFinancialRole,
} from "../services/Auth/resource-authz.service";

export interface CreateProjectData {
  name: string;
  projectCode: string;
  location: string;
  status?: string;
  progress?: number;
  budget?: number;
  contractValue?: number | null;
  currency?: string;
  profileCode?: ProjectProfileCode;
  expectedPersonnel?: number;
  imageUrl?: string;
  description?: string | null;
  startDate?: string | null;
  plannedEndDate?: string | null;
  managerIds?: number[];
  participantIds?: number[];
}

export interface ProjectData
  extends Omit<CreateProjectData, "managerIds" | "participantIds" | "profileCode"> {
  id: number;
  contractValueVat?: number | null;
  contractValueGross?: number | null;
  description?: string | null;
  createdBy?: number;
  modifiedBy?: number | null;
  managerIds?: unknown;
  participantIds?: unknown;
  memberRoles?: Record<string, ProjectFinancialRole>;
  financialPermissions?: ProjectFinancialPermissions;
}

export interface ProjectUserOption {
  id: number;
  name: string;
  email: string;
  role?: string;
}

export interface UpdateProjectPermissionsData {
  managerIds?: number[];
  participantIds?: number[];
  memberRoles?: Record<string, ProjectFinancialRole>;
}

export interface UpdateProjectMemberRolesData {
  memberRoles: Record<string, ProjectFinancialRole>;
}

export interface ProjectListData {
  data: ProjectData[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface IprojectService {
  listActiveUsers(search?: string, actorUserId?: number): Promise<{ data: ProjectUserOption[] }>;
  getProjects(search?: string, page?: number, pageSize?: number, actorUserId?: number): Promise<ProjectListData>;
  getProject(id: number, actorUserId?: number): Promise<ProjectData>;
  createProject(data: CreateProjectData, accessToken?: string, actorUserId?: number): Promise<any>;
  updateProject(id: number, data: CreateProjectData, actorUserId?: number): Promise<any>;
  updateProjectPermissions(
    id: number,
    data: UpdateProjectPermissionsData,
    actorUserId?: number,
  ): Promise<ProjectData>;
  updateProjectMemberRoles(
    id: number,
    data: UpdateProjectMemberRolesData,
    actorUserId?: number,
  ): Promise<ProjectData>;
  deleteProject(id: string, actorUserId?: number): Promise<void>;
}
