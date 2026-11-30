'use client';

import { Panel } from '@/components/crm';
import { Alert, Page } from '@/components/ui';
import { PROJECT_STATUS } from '@/components/work';
import { useApi } from '@/lib/api';
import { date } from '@/lib/format';

interface Project {
  id: number;
  name: string;
  status: string;
  deadline: string | null;
  taskTotal: number;
  taskDone: number;
  milestones: { name: string; dueDate: string | null }[];
}

export default function PortalProjects() {
  const list = useApi<Project[]>('/portal/projects');
  return (
    <Page title="Projects">
      <Alert>{list.error}</Alert>
      {list.data?.length === 0 && <p className="text-sm text-slate-500">No projects.</p>}
      {list.data?.map((project) => (
        <Panel key={project.id} title={project.name}>
          <p className="text-sm">
            {PROJECT_STATUS[project.status]} · {project.taskDone} of {project.taskTotal} tasks complete
            {project.deadline && ` · due ${date(project.deadline)}`}
          </p>
          <ul className="text-sm text-slate-600">
            {project.milestones.map((milestone, index) => (
              <li key={index}>
                ◆ {milestone.name} {date(milestone.dueDate)}
              </li>
            ))}
          </ul>
        </Panel>
      ))}
    </Page>
  );
}
