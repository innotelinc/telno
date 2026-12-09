import Foundation
import Capacitor
import AuthenticationServices
import UIKit

/**
 The sign-in the WebView cannot do.

 The console's own sign-in happens at the edge: nginx sends the browser to
 oauth2-proxy, which sends it to Authentik and comes back with a cookie. An app
 that loads its page from `capacitor://localhost` has no edge to be redirected
 to, and `limitsNavigationsToAppBoundDomains` keeps the WebView from wandering
 off to `auth.innotel.us` anyway.

 So the sheet is opened natively. Apple owns the window, Authentik draws its own
 page inside it, and the authorization code comes back to this app through the
 scheme it registered (`us.innotel.scif://auth`). The code is handed to the page,
 which posts it to the platform; only the server can exchange it, because only
 the server holds the verifier it generated for this attempt.

 JavaScript sees this as `Capacitor.Plugins.ScifSso`:

   signIn({ url, callbackScheme }) -> { url }   the callback URL, unchanged

 Cancel is a rejection, not an empty result: the page has to know the difference
 between "the person gave up" and "Apple handed back nothing".
 */
@objc(ScifSsoPlugin)
public class ScifSsoPlugin: CAPPlugin, CAPBridgedPlugin, ASWebAuthenticationPresentationContextProviding {

    public let identifier = "ScifSsoPlugin"
    public let jsName = "ScifSso"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "signIn", returnType: CAPPluginReturnPromise)
    ]

    /// Held so a second tap cannot open a second sheet, and so the session is not
    /// deallocated while it is on screen.
    private var session: ASWebAuthenticationSession?

    @objc func signIn(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("signIn needs an authorize URL")
            return
        }
        let scheme = call.getString("callbackScheme") ?? "us.innotel.scif"

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.session != nil {
                call.reject("A sign-in is already open")
                return
            }
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { callback, error in
                self.session = nil
                if let error = error as NSError? {
                    if error.domain == ASWebAuthenticationSessionErrorDomain,
                       error.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
                        call.reject("cancelled")
                        return
                    }
                    call.reject(error.localizedDescription)
                    return
                }
                guard let callback else {
                    call.reject("Cerulean returned no callback")
                    return
                }
                call.resolve(["url": callback.absoluteString])
            }
            session.presentationContextProvider = self
            // Not ephemeral: the Authentik session should outlive this sheet, or
            // every sign-in asks for the password and the second-factor again.
            session.prefersEphemeralWebBrowserSession = false
            self.session = session
            if !session.start() {
                self.session = nil
                call.reject("iOS refused to open the sign-in sheet")
            }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        bridge?.viewController?.view.window ?? ASPresentationAnchor()
    }
}
