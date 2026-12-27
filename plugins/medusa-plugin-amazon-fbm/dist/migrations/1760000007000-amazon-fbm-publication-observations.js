// Remote availability seen per offer, the baseline for unexplained-drop detection.
// A separate migration so databases that already applied 1760000005000 receive it.
class AmazonFbmPublicationObservations1760000007000 {
  async up(queryRunner) {
    await queryRunner.query("ALTER TABLE amazon_fbm_publication ADD COLUMN IF NOT EXISTS observations jsonb NOT NULL DEFAULT '{}'");
  }
  async down(queryRunner) {
    await queryRunner.query('ALTER TABLE amazon_fbm_publication DROP COLUMN IF EXISTS observations');
  }
}

module.exports = { AmazonFbmPublicationObservations1760000007000 };
