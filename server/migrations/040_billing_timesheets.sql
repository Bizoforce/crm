-- Some clients approve a timesheet before they are billed. Whether one does is set on the
-- deployment, because the same client may ask for it on some placements and not on others.
ALTER TABLE deployments ADD COLUMN needs_timesheet boolean NOT NULL DEFAULT false;

-- What the client approved for a month: days, or hours when the rate is hourly.
CREATE TABLE deployment_timesheets (
  deployment_id integer      NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  month         date         NOT NULL,
  quantity      numeric(7,2) NOT NULL CHECK (quantity > 0),
  approved_by   text         NOT NULL,
  approved_on   date         NOT NULL,
  note          text         NOT NULL DEFAULT '',
  recorded_by   integer      REFERENCES staff (id) ON DELETE SET NULL,
  recorded_at   timestamptz  NOT NULL DEFAULT now(),
  PRIMARY KEY (deployment_id, month)
);
