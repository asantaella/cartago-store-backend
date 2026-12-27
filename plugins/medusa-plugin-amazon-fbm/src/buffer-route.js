const { bufferFor, queuePublication } = require('./publisher');

const valid = value => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;

// PATCH /variants/{id}/buffer. A variant without an override row is version 1.
function registerBufferRoute(route, failure) {
  route('patch', '/variants/:id/buffer', '/variants/{id}/buffer', async req => {
    const service = req.fbmService;
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).some(key => !['buffer', 'expected_version'].includes(key)) ||
        (body.buffer !== null && !valid(body.buffer)) ||
        !valid(body.expected_version) || body.expected_version < 1) throw failure(400, 'invalid_input');
    const values = [service.fbmOptions.environment, service.fbmOptions.seller_id, req.params.id];
    await service.loadSettings?.();
    return service.activeManager_.transaction(async manager => {
      const [variant] = await manager.query('SELECT id FROM product_variant WHERE id=$1 AND deleted_at IS NULL', [req.params.id]);
      if (!variant) throw failure(404, 'not_found');
      await manager.query(`INSERT INTO amazon_fbm_variant_buffer(environment,seller_id,variant_id,version)
        VALUES($1,$2,$3,1) ON CONFLICT DO NOTHING`, values);
      const [updated] = await manager.query(`UPDATE amazon_fbm_variant_buffer SET buffer=$4,version=version+1
        WHERE environment=$1 AND seller_id=$2 AND variant_id=$3 AND version=$5 RETURNING version`,
      [...values, body.buffer, body.expected_version]);
      if (!updated.length) throw failure(409, 'conflict');
      await queuePublication(service, manager, [req.params.id], 'buffer_updated');
      const result = await bufferFor(manager, service, req.params.id);
      return { variant_id: req.params.id, ...result };
    });
  });
}

module.exports = { registerBufferRoute };
