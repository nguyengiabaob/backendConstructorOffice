export interface CreateProjectData {
  name: string;
  projectCode: string;
  location: string;
  status?: string;
  progress?: number;
  budget?: number;
  expectedPersonnel?: number;
  imageUrl?: string;
  description?: string | null;
}

export interface ProjectData extends CreateProjectData {
  id: number;
  description?: string | null;
  managerIds?: unknown;
  participantIds?: unknown;
}

export interface ProjectListData {
  data: ProjectData[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface IprojectService {
  getProjects(search?: string, page?: number, pageSize?: number): Promise<ProjectListData>;
  getProject(id: number): Promise<ProjectData>;
  createProject(data: CreateProjectData, accessToken?: string, actorUserId?: number): Promise<any>;
  updateProject(id: number, data: CreateProjectData): Promise<any>;
  deleteProject(id: string): Promise<void>;
}
