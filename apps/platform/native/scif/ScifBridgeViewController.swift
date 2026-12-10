import Capacitor
import UIKit

/**
 The one thing the template's view controller cannot do for us: register the
 app's own plugins.

 Capacitor 6 and later do not scan the binary for plugins. The bridge reads
 `packageClassList` out of the generated `capacitor.config.json` and looks each
 name up with `NSClassFromString`. That works by luck as much as by design: if
 the name in the JSON and the runtime name of the Swift class ever disagree, the
 lookup returns nil, nothing is logged, and the page sees
 `Capacitor.Plugins.ScifCall` as undefined — "this app build has no call bridge"
 on a build that plainly contains the class.

 Registering here removes the lookup. `capacitorDidLoad()` is called once the
 bridge exists and before the first page loads, which is exactly the window
 PushKit needs: a VoIP push that arrives before the call manager is wired up
 wakes nothing.

 Registration is conditional, so the `packageClassList` path stays harmless: if
 the bridge already has the plugin, this leaves it alone rather than loading a
 second instance and sending every event twice.
 */
@objc(ScifBridgeViewController)
public class ScifBridgeViewController: CAPBridgeViewController {

    public override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let bridge = bridge else {
            CAPLog.print("⚡️  ScifBridge: no bridge at capacitorDidLoad; plugins were not registered")
            return
        }
        register(ScifCallPlugin(), as: "ScifCall", on: bridge)
        register(ScifSsoPlugin(), as: "ScifSso", on: bridge)
        register(ScifSpeechPlugin(), as: "ScifSpeech", on: bridge)
        register(ScifBiometricsPlugin(), as: "ScifBiometrics", on: bridge)
    }

    private func register(_ plugin: CAPPlugin, as jsName: String, on bridge: CAPBridgeProtocol) {
        if bridge.plugin(withName: jsName) != nil { return }
        bridge.registerPluginInstance(plugin)
    }
}
