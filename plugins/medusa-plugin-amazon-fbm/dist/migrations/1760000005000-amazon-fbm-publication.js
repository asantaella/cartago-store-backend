class AmazonFbmPublication1760000005000 {
  async up(queryRunner) {
    // One publication intent per variant. `submissions` records writes that are
    // not yet visible in Amazon; `locked_*` serializes workers per variant.
    await queryRunner.query(`CREATE TABLE amazon_fbm_publication (
      environment text NOT NULL CHECK (environment IN ('mock','live')), seller_id text NOT NULL, variant_id text NOT NULL,
      revision bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','failed')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_attempt_at timestamptz,
      last_submitted_quantity integer CHECK (last_submitted_quantity >= 0),
      last_observed_quantity integer CHECK (last_observed_quantity >= 0),
      last_issue jsonb,
      submissions jsonb NOT NULL DEFAULT '{}',
      observations jsonb NOT NULL DEFAULT '{}',
      locked_token uuid, locked_until timestamptz,
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (environment, seller_id, variant_id)
    )`);
    await queryRunner.query(`CREATE TABLE amazon_fbm_variant_buffer (
      environment text NOT NULL CHECK (environment IN ('mock','live')), seller_id text NOT NULL, variant_id text NOT NULL,
      buffer integer CHECK (buffer >= 0),
      version integer NOT NULL CHECK (version >= 1),
      PRIMARY KEY (environment, seller_id, variant_id)
    )`);
  }
  async down(queryRunner) {
    await queryRunner.query("DROP TABLE amazon_fbm_variant_buffer");
    await queryRunner.query("DROP TABLE amazon_fbm_publication");
  }
}
module.exports = { AmazonFbmPublication1760000005000 };
