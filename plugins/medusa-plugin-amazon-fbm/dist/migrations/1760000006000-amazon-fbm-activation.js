const kinds = list => `ALTER TABLE amazon_fbm_job DROP CONSTRAINT amazon_fbm_job_kind_check,
  ADD CONSTRAINT amazon_fbm_job_kind_check CHECK (kind IN (${list.map(kind => `'${kind}'`).join(',')}))`;
const previous = ['orders', 'offers', 'stock', 'reconciliation', 'incident_review'];

class AmazonFbmActivation1760000006000 {
  async up(queryRunner) {
    await queryRunner.query(kinds([...previous, 'activation_preview', 'activation_confirm']));
    await queryRunner.query(`CREATE TABLE amazon_fbm_settings (
      environment text NOT NULL CHECK (environment IN ('mock','live')), seller_id text NOT NULL,
      version integer NOT NULL DEFAULT 1, mode text NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('dry_run','active')),
      activation_revision integer NOT NULL DEFAULT 0, activated_at timestamptz,
      warehouse_id text NOT NULL, order_poll_seconds integer NOT NULL DEFAULT 300 CHECK (order_poll_seconds >= 60),
      reconciliation_seconds integer NOT NULL DEFAULT 1800 CHECK (reconciliation_seconds >= 60),
      automation_enabled boolean NOT NULL DEFAULT false, default_buffer integer NOT NULL CHECK (default_buffer >= 0),
      marketplace_ids jsonb NOT NULL, history_cutoff timestamptz NOT NULL,
      PRIMARY KEY (environment, seller_id)
    )`);
    // One durable preview or confirmation command. A completed preview also holds its snapshot.
    await queryRunner.query(`CREATE TABLE amazon_fbm_activation (
      job_id uuid PRIMARY KEY REFERENCES amazon_fbm_job(id),
      environment text NOT NULL CHECK (environment IN ('mock','live')), seller_id text NOT NULL,
      actor text NOT NULL, request jsonb NOT NULL,
      snapshot_id uuid, snapshot jsonb, fingerprint text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await queryRunner.query('CREATE UNIQUE INDEX amazon_fbm_activation_snapshot ON amazon_fbm_activation(snapshot_id)');
    await queryRunner.query('ALTER TABLE amazon_fbm_resolution ADD COLUMN consumed_at timestamptz');
  }
  async down(queryRunner) {
    await queryRunner.query('ALTER TABLE amazon_fbm_resolution DROP COLUMN consumed_at');
    await queryRunner.query('DROP TABLE amazon_fbm_activation');
    await queryRunner.query('DROP TABLE amazon_fbm_settings');
    await queryRunner.query("DELETE FROM amazon_fbm_job WHERE kind IN ('activation_preview','activation_confirm')");
    await queryRunner.query(kinds(previous));
  }
}
module.exports = { AmazonFbmActivation1760000006000 };
