// The tick boxes for a set of permissions, used by roles and by one person's own set.
const ACTION_LABEL: Record<string, string> = { view_own: 'View own', view: 'View all', create: 'Create', edit: 'Edit', delete: 'Delete' };

export function PermissionBoxes({ features, chosen }: { features: Record<string, string[]>; chosen?: Record<string, string[]> }) {
  return Object.entries(features).map(([feature, actions]) => (
    <fieldset key={feature} className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <legend className="mb-1 font-medium capitalize">{feature.replace('crm_', 'CRM ').replace('_', ' ')}</legend>
      {actions.map((action) => (
        <label key={action} className="flex items-center gap-1">
          <input type="checkbox" name={`p:${feature}`} value={action} defaultChecked={chosen?.[feature]?.includes(action)} />
          {ACTION_LABEL[action] ?? action}
        </label>
      ))}
    </fieldset>
  ));
}

export function readPermissions(features: Record<string, string[]>, form: HTMLFormElement) {
  const data = new FormData(form);
  return Object.fromEntries(
    Object.keys(features)
      .map((feature) => [feature, data.getAll(`p:${feature}`) as string[]])
      .filter(([, actions]) => actions.length > 0),
  );
}
