//! The import-free guest only translates WIT values. Loop core owns decisions.
wit_bindgen::generate!({
    path: "../wit",
    world: "workspace-engine",
});

use exports::loopkit::workspace_engine::preview_api::{Guest, Receipt, Refusal, Reply, Request};
use loop_core::workspace_preview as core_preview;

struct Engine;

impl Guest for Engine {
    fn preview(query: Request) -> Reply {
        use core_preview::Refusal as Reason;
        match core_preview::preview(&core_preview::Request {
            selection: query.selection,
            revision: query.revision,
            catalog: query.catalog,
            catalog_revision: query.catalog_revision,
            task: query.task,
            profiles: query.profiles,
            graph: query.graph,
            graph_revision: query.graph_revision,
        }) {
            core_preview::Reply::Planned(value) => Reply::Planned(Receipt {
                plan: value.plan,
                view: value.view,
                inputs: value.inputs,
                fingerprint: value.fingerprint,
            }),
            core_preview::Reply::Refused(reason) => Reply::Refused(match reason {
                Reason::InvalidInput => Refusal::InvalidInput,
                Reason::StaleRevision => Refusal::StaleRevision,
                Reason::InvalidCatalog => Refusal::InvalidCatalog,
                Reason::MissingTask => Refusal::MissingTask,
                Reason::WrongProvider => Refusal::WrongProvider,
                Reason::MissingCapability => Refusal::MissingCapability,
                Reason::InvalidGraph => Refusal::InvalidGraph,
                Reason::Cycle => Refusal::Cycle,
                Reason::IncompleteSelection => Refusal::IncompleteSelection,
                Reason::Limit => Refusal::Limit,
            }),
        }
    }
}

export!(Engine);
