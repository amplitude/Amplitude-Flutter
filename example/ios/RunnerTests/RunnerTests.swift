import Flutter
import UIKit
import XCTest

import AmplitudeSwift
@testable import amplitude_flutter

class RunnerTests: XCTestCase {

  /// Sends an `init` method call through the plugin and returns the resulting
  /// Amplitude instance created for the given `instanceName`.
  private func initPlugin(arguments: [String: Any], instanceName: String) -> Amplitude? {
    let plugin = SwiftAmplitudeFlutterPlugin()
    let call = FlutterMethodCall(methodName: "init", arguments: arguments)
    plugin.handle(call) { _ in }
    return plugin.instances[instanceName]
  }

  /// A configured `deviceId` (passed from Dart `Configuration.deviceId`) must be
  /// applied to the native Amplitude instance, matching Android semantics.
  func testInitAppliesConfiguredDeviceId() {
    let instanceName = "test_device_id_\(UUID().uuidString)"
    let expectedDeviceId = "configured-device-id-\(UUID().uuidString)"

    let amplitude = initPlugin(
      arguments: [
        "apiKey": "test-api-key",
        "instanceName": instanceName,
        "deviceId": expectedDeviceId,
      ],
      instanceName: instanceName
    )

    XCTAssertNotNil(amplitude, "init should create an Amplitude instance")
    XCTAssertEqual(amplitude?.getDeviceId(), expectedDeviceId)
  }

  /// When no `deviceId` is configured, init still succeeds and the SDK falls back
  /// to its own generated device id rather than the configured value.
  func testInitWithoutDeviceIdFallsBackToGeneratedId() {
    let instanceName = "test_no_device_id_\(UUID().uuidString)"

    let amplitude = initPlugin(
      arguments: [
        "apiKey": "test-api-key",
        "instanceName": instanceName,
      ],
      instanceName: instanceName
    )

    XCTAssertNotNil(amplitude, "init should create an Amplitude instance")
    XCTAssertNotNil(amplitude?.getDeviceId(), "SDK should generate a device id when none is configured")
  }

  /// A failed init (e.g. missing apiKey) must be reported back to Dart as a
  /// FlutterError so `isBuilt` resolves to false, rather than silently reporting
  /// success with no instance created.
  func testInitWithMissingApiKeyReportsFlutterError() {
    let instanceName = "test_missing_api_key_\(UUID().uuidString)"
    let plugin = SwiftAmplitudeFlutterPlugin()
    let call = FlutterMethodCall(methodName: "init", arguments: ["instanceName": instanceName])

    var captured: Any?
    plugin.handle(call) { captured = $0 }

    XCTAssertTrue(captured is FlutterError, "init without apiKey should report a FlutterError")
    XCTAssertNil(plugin.instances[instanceName], "no instance should be created when init fails")
  }

  /// Each instance forwards remote config through one subscription, made on
  /// its own client; re-init with the same name replaces it.
  func testInitSubscribesToRemoteConfigOncePerInstanceName() {
    let instanceName = "test_remote_config_\(UUID().uuidString)"
    let plugin = SwiftAmplitudeFlutterPlugin()
    let call = FlutterMethodCall(
      methodName: "init",
      arguments: ["apiKey": "test-api-key", "instanceName": instanceName]
    )

    plugin.handle(call) { _ in }
    let first = plugin.remoteConfigSubscriptions[instanceName]
    plugin.handle(call) { _ in }
    let second = plugin.remoteConfigSubscriptions[instanceName]

    XCTAssertEqual(plugin.remoteConfigSubscriptions.count, 1)
    XCTAssertNotNil(first)
    XCTAssertNotNil(second)
    XCTAssertTrue(second?.client === plugin.instances[instanceName]?.amplitudeContext.remoteConfigClient)
    XCTAssertFalse(first?.client === second?.client, "re-init should subscribe on the new instance's client")
  }
  /// With autocapture remote config off, the native SDK gets it off and the
  /// plugin forwards nothing to Dart.
  func testInitWithAutocaptureRemoteConfigOffDoesNotSubscribe() {
    let instanceName = "test_remote_config_off_\(UUID().uuidString)"
    let plugin = SwiftAmplitudeFlutterPlugin()
    plugin.handle(FlutterMethodCall(
      methodName: "init",
      arguments: [
        "apiKey": "test-api-key",
        "instanceName": instanceName,
        "enableAutocaptureRemoteConfig": false,
      ]
    )) { _ in }

    XCTAssertEqual(plugin.instances[instanceName]?.configuration.enableAutoCaptureRemoteConfig, false)
    XCTAssertNil(plugin.remoteConfigSubscriptions[instanceName])
  }

  /// Without the key, the SDK's own default applies, which is on.
  func testInitWithoutEnableAutocaptureRemoteConfigKeepsItOn() {
    let instanceName = "test_remote_config_default_\(UUID().uuidString)"

    let amplitude = initPlugin(
      arguments: [
        "apiKey": "test-api-key",
        "instanceName": instanceName,
      ],
      instanceName: instanceName
    )

    XCTAssertEqual(amplitude?.configuration.enableAutoCaptureRemoteConfig, true)
  }
}
