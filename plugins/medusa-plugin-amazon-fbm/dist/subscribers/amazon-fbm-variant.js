const { queuePublication } = require("../../src/publisher");

// Variant events only invalidate: the publisher recomputes from committed state.
class AmazonFbmVariantSubscriber {
  constructor(container) {
    const handle = async data => {
      let service;
      // The plugin may be disabled, in which case the service is not registered.
      try { service = container.amazonFbmService; } catch { return; }
      if (!service || !data?.id) return;
      await service.activeManager_.transaction(manager => queuePublication(service, manager, [data.id], "variant_event"));
    };
    // Legacy inventory changes are emitted as variant updates.
    for (const event of ["product-variant.updated", "product-variant.deleted"]) {
      container.eventBusService.subscribe(event, handle, { subscriberId: `amazon-fbm-publication:${event}` });
    }
  }
}
module.exports.default = AmazonFbmVariantSubscriber;
