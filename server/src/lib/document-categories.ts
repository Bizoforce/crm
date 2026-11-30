// The kinds of document kept on an employee and on a candidate.
export const CATEGORIES = {
  employees: [
    'ID proof',
    'Address proof',
    'Offer letter',
    'Employment contract',
    'Education certificate',
    'Experience letter',
    'Bank and tax',
    'Medical',
    'Other',
  ],
  candidates: ['Resume', 'ID proof', 'Address proof', 'Education certificate', 'Experience letter', 'Bank and tax', 'Other'],
};

// What the person is asked for on their own upload link. Letters the company itself writes are not.
export const SELF_UPLOAD = {
  employees: CATEGORIES.employees.filter((name) => name !== 'Offer letter' && name !== 'Employment contract'),
  candidates: CATEGORIES.candidates,
};

export const categoriesFor = (owner: string): string[] => (owner === 'employees' || owner === 'candidates' ? CATEGORIES[owner] : []);
