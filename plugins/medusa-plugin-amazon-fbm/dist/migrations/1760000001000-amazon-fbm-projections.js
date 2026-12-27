class AmazonFbmProjections1760000001000 {
  async up(queryRunner) {
    await queryRunner.query(`CREATE TABLE amazon_fbm_projection (
      id uuid PRIMARY KEY, environment text NOT NULL CHECK(environment IN ('mock','live')),
      seller_id text NOT NULL, kind text NOT NULL CHECK(kind IN ('orders','offers','incidents','polls')),
      identity text NOT NULL, marketplace_id text NOT NULL,
      data jsonb NOT NULL, state jsonb NOT NULL DEFAULT '{}',
      UNIQUE(environment,seller_id,kind,identity)
    )`);
    await queryRunner.query(`CREATE INDEX amazon_fbm_projection_scope
      ON amazon_fbm_projection(environment,seller_id,kind,marketplace_id)`);
    await queryRunner.query(`CREATE INDEX amazon_fbm_projection_data ON amazon_fbm_projection USING gin(data)`);
    await queryRunner.query(`CREATE TABLE amazon_fbm_simulation (
      id uuid PRIMARY KEY, environment text NOT NULL CHECK(environment IN ('mock','live')),
      seller_id text NOT NULL, line_id uuid NOT NULL, source_revision timestamptz NOT NULL,
      proposed_effect text NOT NULL CHECK(proposed_effect IN ('hold','debit','informational','review_required')),
      units integer NOT NULL CHECK(units >= 0), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE(environment,seller_id,line_id,source_revision,proposed_effect,units)
    )`);
  }
  async down(queryRunner) {
    await queryRunner.query("DROP TABLE amazon_fbm_simulation");
    await queryRunner.query("DROP TABLE amazon_fbm_projection");
  }
}
module.exports = { AmazonFbmProjections1760000001000 };
