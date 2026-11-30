// The company logo, if one was uploaded. The version in the address refreshes browser copies.
export function Logo({ company, className = 'max-h-16 max-w-48' }: { company: Record<string, string>; className?: string }) {
  if (!company.logo) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={`/api/public/logo?v=${company.logo}`} alt={company.companyName || 'Company logo'} className={`object-contain ${className}`} />;
}
