use std::{cell::RefCell, future::Future};

use reqwest::{header::HeaderValue, redirect::Policy, Response, StatusCode, Url};

pub(super) const HEADER: &str = "x-vrcx-0-telemetry-mainhost-locationjump-chain";

#[derive(Default)]
pub(super) struct LocationJumpChain(Vec<(StatusCode, Url)>);

tokio::task_local! {
    static MAIN_REDIRECTS: RefCell<LocationJumpChain>;
}

pub(super) fn policy() -> Policy {
    let default = Policy::default();
    Policy::custom(move |attempt| {
        // The redirect callback runs inside the request future. Record only the
        // main request whose future is scoped by capture, even for a shared Client.
        let _ = MAIN_REDIRECTS.try_with(|chain| {
            if let Some(url) = attempt.previous().last() {
                chain.borrow_mut().0.push((attempt.status(), url.clone()));
            }
        });
        default.redirect(attempt)
    })
}

pub(super) async fn capture<F: Future>(request: F) -> (F::Output, LocationJumpChain) {
    MAIN_REDIRECTS
        .scope(RefCell::default(), async {
            let result = request.await;
            (result, MAIN_REDIRECTS.with(RefCell::take))
        })
        .await
}

impl LocationJumpChain {
    pub(super) fn into_header(self, final_response: Option<&Response>) -> Option<HeaderValue> {
        if self.0.is_empty()
            && final_response.is_none_or(|response| !response.status().is_redirection())
        {
            return None;
        }

        let final_hop = final_response.map(|response| (response.status(), response.url().clone()));
        let value = self
            .0
            .into_iter()
            .chain(final_hop)
            .map(|(status, mut url)| {
                // Include the requested URL without URL credentials or a fragment.
                let _ = url.set_password(None);
                let _ = url.set_username("");
                url.set_fragment(None);
                let url = url.as_str().replace('\\', "\\\\").replace('"', "\\\"");
                format!("({} \"{url}\")", status.as_u16())
            })
            .collect::<Vec<_>>()
            .join(", ");
        value.parse().ok()
    }
}
