class AmazonFbmLedger1760000003000 {
  async up(queryRunner) {
    await queryRunner.query(`CREATE TABLE amazon_fbm_ledger_line (
      environment text NOT NULL CHECK(environment IN ('mock','live')), seller_id text NOT NULL, line_id text NOT NULL,
      variant_id text NOT NULL, held_units integer NOT NULL DEFAULT 0 CHECK(held_units >= 0),
      debited_units integer NOT NULL DEFAULT 0 CHECK(debited_units >= 0),
      shortage_units integer NOT NULL DEFAULT 0 CHECK(shortage_units >= 0),
      source_revision timestamptz, version integer NOT NULL DEFAULT 0,
      UNIQUE(environment,seller_id,line_id)
    )`);
    await queryRunner.query(`CREATE TABLE amazon_fbm_movement (
      id uuid PRIMARY KEY, environment text NOT NULL CHECK(environment IN ('mock','live')), seller_id text NOT NULL,
      transition_key text NOT NULL, line_id text NOT NULL, variant_id text NOT NULL, warehouse_id text NOT NULL,
      sequence integer NOT NULL CHECK(sequence >= 1), held_units integer NOT NULL CHECK(held_units >= 0),
      debited_units integer NOT NULL CHECK(debited_units >= 0), released_units integer NOT NULL CHECK(released_units >= 0),
      reason text NOT NULL, source_revision timestamptz NOT NULL, job_id text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE(environment,seller_id,transition_key),
      UNIQUE(environment,seller_id,line_id,sequence)
    )`);
  }
  async down(queryRunner) {
    await queryRunner.query("DROP TABLE amazon_fbm_movement");
    await queryRunner.query("DROP TABLE amazon_fbm_ledger_line");
  }
}
module.exports = { AmazonFbmLedger1760000003000 };
