#if os(iOS)
import Flutter
import UIKit
#elseif os(macOS)
import FlutterMacOS
#endif

import AmplitudeSwift

internal var pluginInstance: SwiftAmplitudeFlutterPlugin?

// Unchecked: Flutter calls `handle` on the main thread, its platform thread.
// It calls `detachFromEngine` from the engine's `dealloc`, which runs on main
// in practice. The remote config callback hops to main before touching any
// state.
@objc public class SwiftAmplitudeFlutterPlugin: NSObject, FlutterPlugin, @unchecked Sendable {
    var instances: [String: Amplitude] = [:]
    static let methodChannelName = "amplitude_flutter"

    /// The channel to Dart, used to forward remote config.
    var channel: FlutterMethodChannel?

    /// A remote config subscription, with the client that made it, so it can
    /// be ended. A callback checks `id` to tell whether it still belongs to
    /// the current subscription.
    struct RemoteConfigSubscription {
        let id: UUID
        let client: RemoteConfigClient
        let token: RemoteConfigClient.RemoteConfigSubscription
    }

    /// Each instance's remote config subscription, ended when the instance is
    /// replaced or the plugin detaches.
    var remoteConfigSubscriptions: [String: RemoteConfigSubscription] = [:]

    /// Returns an Amplitude instance by its instance name.
    /// This method is intended to be used by other Amplitude SDKs to be able to
    /// access the underlying Amplitude instance from a native context.
    ///
    /// - parameter id: The instance name of the Amplitude instance.
    /// - returns: The Amplitude instance or `nil` if not found.
    @_spi(AmplitudeFlutterPlugin) public static func getAmplitudeInstanceById(_ id: String) -> Amplitude? {
      guard let pluginInstance = pluginInstance else {
          return nil
      }

      return pluginInstance.instances[id]
    }

    public static func register(with registrar: FlutterPluginRegistrar) {
        #if os(iOS)
            let messenger = registrar.messenger()
        #else
            let messenger = registrar.messenger
        #endif
        let channel = FlutterMethodChannel(name: methodChannelName, binaryMessenger: messenger)
        let instance = SwiftAmplitudeFlutterPlugin()
        instance.channel = channel
        registrar.addMethodCallDelegate(instance, channel: channel)
        pluginInstance = instance
    }

    public func detachFromEngine(for registrar: FlutterPluginRegistrar) {
        for subscription in remoteConfigSubscriptions.values {
            subscription.client.unsubscribe(subscription.token)
        }
        remoteConfigSubscriptions.removeAll()
        pluginInstance = nil
    }

    /// The remote config Dart follows: the `key` the message to Dart carries,
    /// and the path the plugin subscribes to, the one native iOS autocapture
    /// follows. Dart only knows the key.
    static let autocaptureRemoteConfig = (key: "autocapture", path: "analyticsSDK.iosSDK.autocapture")

    /// Forwards the `autocapture` block of the native SDK's remote config to
    /// Dart, which captures taps and can't read remote config itself, unless
    /// the instance turned off autocapture remote config. Ends any earlier
    /// subscription for the same instance name either way.
    ///
    /// The callback runs on the client's own queue; Flutter's channel must be
    /// used on the main thread. `unsubscribe` takes effect later, so a
    /// callback from a replaced instance can still arrive and is dropped.
    func forwardAutocaptureRemoteConfig(_ amplitude: Amplitude) {
        let name = amplitude.configuration.instanceName
        if let existing = remoteConfigSubscriptions.removeValue(forKey: name) {
            existing.client.unsubscribe(existing.token)
        }
        guard amplitude.configuration.enableAutoCaptureRemoteConfig else {
            return
        }
        let client = amplitude.amplitudeContext.remoteConfigClient
        let (key, path) = Self.autocaptureRemoteConfig
        let id = UUID()
        let token = client.subscribe(key: path, deliveryMode: .all) { [weak self] config, source, _ in
            DispatchQueue.main.async {
                guard let self, self.remoteConfigSubscriptions[name]?.id == id else {
                    return
                }
                self.instances[name]?.logger?.debug(message: "Forwarding remote config for \(path) (\(source)): \(String(describing: config))")
                self.channel?.invokeMethod(
                    "remoteConfig",
                    arguments: ["instanceName": name, "key": key, "config": config as Any? ?? NSNull()]
                )
            }
        }
        remoteConfigSubscriptions[name] = RemoteConfigSubscription(id: id, client: client, token: token)
    }

    public func handle(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
        if call.method == "init" {
            guard let configArgs = call.arguments as? [String: Any] else {
                result(FlutterError(
                    code: "amplitude_init_failed",
                    message: "Initialization arguments must be a dictionary.",
                    details: nil
                ))
                return
            }

            let amplitude: Amplitude
            do {
                amplitude = Amplitude(configuration: try getConfiguration(args: configArgs))
            } catch {
                result(FlutterError(
                    code: "amplitude_init_failed",
                    message: "Amplitude initialization failed.",
                    details: String(describing: error)
                ))
                return
            }
            instances[amplitude.configuration.instanceName] = amplitude
            forwardAutocaptureRemoteConfig(amplitude)

            // Set library
            amplitude.add(
                plugin: FlutterLibraryPlugin(
                    library: configArgs["library"] as? String ?? "amplitude-flutter/unknown"
                )
            )

            amplitude.logger?.debug(message: "Amplitude has been successfully initialized.")

            result("init called..")
            return
        }

        let arguments = call.arguments as? [String: Any]
        let instanceName = arguments?["instanceName"] as? String ?? "$default_instance"
        let amplitude = instances[instanceName]

        switch call.method {
        case "track", "identify", "groupIdentify", "setGroup", "revenue":
            guard let args = arguments?["event"] as? [String: Any] else {
                print("\(call.method) called but call.arguments type casting failed.")
                return
            }

            do {
                let event = try getEvent(instance: amplitude, args: args)
                amplitude?.track(event: event)
                amplitude?.logger?.debug(message: "Track \(call.method) event: \(String(describing: call.arguments))")

                result("\(call.method) called..")
            } catch {
                amplitude?.logger?.warn(message: "\(call.method) called but failed.")
            }

        case "getUserId":
            let userId = amplitude?.getUserId()
            amplitude?.logger?.debug(message: "Get userId: \(String(describing: userId))")

            result(userId)

        case "setUserId":
            guard let args = arguments?["properties"] as? [String: Any] else {
                print("\(call.method) called but call.arguments type casting failed.")
                return
            }

            let userId = args["setUserId"]
            if userId is NSNull {
                amplitude?.setUserId(userId: nil)
                amplitude?.logger?.debug(message: "Set userId to nil")
            } else if let userId = userId as? String {
                amplitude?.setUserId(userId: userId)
                amplitude?.logger?.debug(message: "Set userId to \(String(describing: userId))")
            } else {
                amplitude?.logger?.warn(message: "setUserId type casting to String failed.")
                return
            }

            result("setUserId called..")

        case "getDeviceId":
            let deviceId = amplitude?.getDeviceId()
            amplitude?.logger?.debug(message: "Get deviceId: \(String(describing: deviceId))")

            result(deviceId)

        case "setDeviceId":
            guard let args = arguments?["properties"] as? [String: Any] else {
                print("\(call.method) called but call.arguments type casting failed.")
                return
            }
            let deviceId = args["setDeviceId"]
            if deviceId is NSNull {
                amplitude?.setDeviceId(deviceId: nil)
                amplitude?.logger?.debug(message: "Set deviceId to nil")
            } else if let deviceId = deviceId as? String {
                amplitude?.setDeviceId(deviceId: deviceId)
                amplitude?.logger?.debug(message: "Set deviceId to \(String(describing: deviceId))")
            } else {
                amplitude?.logger?.warn(message: "setDeviceId type casting to String failed.")
                return
            }

            result("setDeviceId called..")

        case "getSessionId":
            let sessionId = amplitude?.getSessionId()
            amplitude?.logger?.debug(message: "Get sessionId: \(String(describing: sessionId))")

            result(sessionId)

        case "setOptOut":
            guard let args = arguments?["properties"] as? [String: Any] else {
                print("\(call.method) called but call.arguments type casting failed.")
                return
            }
            if let enabled = args["setOptOut"] as? Bool {
                amplitude?.optOut = enabled
                amplitude?.logger?.debug(message: "Set optOut to \(enabled)")
            } else {
                amplitude?.logger?.warn(message: "setOptOut type casting to Bool failed.")
                return
            }

            result("setOptOut called..")

        case "reset":
            amplitude?.reset()
            amplitude?.logger?.debug(message: "Reset userId and deviceId.")

            result("reset called..")

        case "flush":
            amplitude?.flush()
            amplitude?.logger?.debug(message: "Flush events.")

            result("flush called..")

        default:
            amplitude?.logger?.debug(message: "Method \(call.method) is not recognized.")
            result(FlutterMethodNotImplemented)
        }
    }

    private func getConfiguration(args: [String: Any]) throws -> Configuration {
        guard let apiKey = args["apiKey"] as? String else {
            print("apiKey type casting failed.")
            throw AmplitudeFlutterPluginError.apiKeyNotFound
        }

        let instanceName = args["instanceName"] as? String ?? Constants.Configuration.DEFAULT_INSTANCE
        let migrateLegacyData = args["migrateLegacyData"] as? Bool ?? true

        // The Dart Configuration constructor resolves the effective autocapture
        // value: a map for AutocaptureOptions/AutocaptureEnabled (derived from
        // defaultTracking when not set explicitly), or `false` for
        // AutocaptureDisabled. Translate either shape into an AutocaptureOptions
        // option set; if neither is present (e.g. a direct channel caller),
        // fall back to the native SDK defaults.
        let autocaptureOptions: AutocaptureOptions = {
            switch args["autocapture"] {
            case let disabled as Bool where disabled == false:
                return []
            case let map as [String: Any]:
                var opts: AutocaptureOptions = []
                if (map["sessions"] as? Bool) == true { opts.insert(.sessions) }
                if (map["appLifecycles"] as? Bool) == true { opts.insert(.appLifecycles) }
                return opts
            default:
                return Configuration.Defaults.autocaptureOptions
            }
        }()

        // Amplitude-Swift takes this one only in the initializer; it has no setter.
        let enableAutoCaptureRemoteConfig = args["enableAutocaptureRemoteConfig"] as? Bool
            ?? Configuration.Defaults.enableAutoCaptureRemoteConfig

        let configuration = Configuration(
            apiKey: apiKey,
            instanceName: instanceName,
            autocapture: autocaptureOptions,
            migrateLegacyData: migrateLegacyData,
            enableAutoCaptureRemoteConfig: enableAutoCaptureRemoteConfig)

        if let flushQueueSize = args["flushQueueSize"] as? Int {
            configuration.flushQueueSize = flushQueueSize
        }
        if let flushIntervalMillis = args["flushIntervalMillis"] as? Int {
            configuration.flushIntervalMillis = flushIntervalMillis
        }
        if let optOut = args["optOut"] as? Bool {
            configuration.optOut = optOut
        }
        if let logLevel = args["logLevel"] as? String {
            configuration.logLevel = logLevelFromString(logLevel)
            configuration.loggerProvider.logLevel = configuration.logLevel.rawValue
        }
        if let minIdLength = args["minIdLength"] as? Int {
            configuration.minIdLength = minIdLength
        }
        if let partnerId = args["partnerId"] as? String {
            configuration.partnerId = partnerId
        }
        if let flushMaxRetries = args["flushMaxRetries"] as? Int {
            configuration.flushMaxRetries = flushMaxRetries
        }
        if let useBatch = args["useBatch"] as? Bool {
            configuration.useBatch = useBatch
        }
        if let serverZone = args["serverZone"] as? String, let serverZoneValue = ServerZone(
            rawValue: serverZone.uppercased()) {
            configuration.serverZone = serverZoneValue
        }
        if let serverUrl = args["serverUrl"] as? String {
            configuration.serverUrl = serverUrl
        }
        if let trackingOptionsDict = args["trackingOptions"] as? [String: Any] {
            configuration.trackingOptions = convertMapToTrackingOptions(map: trackingOptionsDict)
        }
        if let enableCoppaControl = args["enableCoppaControl"] as? Bool {
            configuration.enableCoppaControl = enableCoppaControl
        }
        if let flushEventsOnClose = args["flushEventsOnClose"] as? Bool {
            configuration.flushEventsOnClose = flushEventsOnClose
        }
        if let minTimeBetweenSessionsMillis = args["minTimeBetweenSessionsMillis"] as? Int {
            configuration.minTimeBetweenSessionsMillis = minTimeBetweenSessionsMillis
        }
        if let identifyBatchIntervalMillis = args["identifyBatchIntervalMillis"] as? Int {
            configuration.identifyBatchIntervalMillis = identifyBatchIntervalMillis
        }
        if let deviceId = args["deviceId"] as? String {
            configuration.deviceId = deviceId
        }

        return configuration
    }

    private func logLevelFromString(_ logLevelString: String) -> LogLevelEnum {
        switch logLevelString.lowercased() {
        case "off":
            return .OFF
        case "error":
            return .ERROR
        case "warn":
            return .WARN
        case "log":
            return .LOG
        case "debug":
            return .DEBUG
        default:
            return .DEBUG
        }
    }

    private func convertMapToTrackingOptions(map: [String: Any]) -> TrackingOptions {
        let trackingOptions = TrackingOptions()

        if let ipAddress = map["ipAddress"] as? Bool, !ipAddress {
            trackingOptions.disableTrackIpAddress()
        }
        if let language = map["language"] as? Bool, !language {
            trackingOptions.disableTrackLanguage()
        }
        if let platform = map["platform"] as? Bool, !platform {
            trackingOptions.disableTrackPlatform()
        }
        if let region = map["region"] as? Bool, !region {
            trackingOptions.disableTrackRegion()
        }
        if let dma = map["dma"] as? Bool, !dma {
            trackingOptions.disableTrackDMA()
        }
        if let country = map["country"] as? Bool, !country {
            trackingOptions.disableTrackCountry()
        }
        if let city = map["city"] as? Bool, !city {
            trackingOptions.disableTrackCity()
        }
        if let carrier = map["carrier"] as? Bool, !carrier {
            trackingOptions.disableTrackCarrier()
        }
        if let deviceModel = map["deviceModel"] as? Bool, !deviceModel {
            trackingOptions.disableTrackDeviceModel()
        }
        if let deviceManufacturer = map["deviceManufacturer"] as? Bool, !deviceManufacturer {
            trackingOptions.disableTrackDeviceManufacturer()
        }
        if let osVersion = map["osVersion"] as? Bool, !osVersion {
            trackingOptions.disableTrackOsVersion()
        }
        if let osName = map["osName"] as? Bool, !osName {
            trackingOptions.disableTrackOsName()
        }
        if let versionName = map["versionName"] as? Bool, !versionName {
            trackingOptions.disableTrackVersionName()
        }
        if let idfv = map["idfv"] as? Bool, !idfv {
            trackingOptions.disableTrackIDFV()
        }

        return trackingOptions
    }

    private func getEvent(instance amplitude: Amplitude?, args: [String: Any]) throws -> BaseEvent {
        guard let eventType = args["event_type"] as? String else {
            amplitude?.logger?.warn(message: "eventType type casting failed.")
            throw AmplitudeFlutterPluginError.eventTypeNotFound
        }

        let event = BaseEvent(eventType: eventType)

        if let eventProperties = args["event_properties"] as? [String: Any] {
            event.eventProperties = eventProperties
        }
        if let userProperties = args["user_properties"] as? [String: Any] {
            event.userProperties = userProperties
        }
        if let groups = args["groups"] as? [String: Any] {
            event.groups = groups
        }
        if let groupProperties = args["group_properties"] as? [String: Any] {
            event.groupProperties = groupProperties
        }
        if let userId = args["user_id"] as? String {
            event.userId = userId
        }
        if let deviceId = args["device_id"] as? String {
            event.deviceId = deviceId
        }
        if let timestamp = args["timestamp"] as? Int {
            event.timestamp = Int64(timestamp)
        }
        if let eventId = args["event_id"] as? Int {
            event.eventId = Int64(eventId)
        }
        if let sessionId = args["session_id"] as? Int {
            event.sessionId = Int64(sessionId)
        }
        if let insertId = args["insert_id"] as? String {
            event.insertId = insertId
        }
        if let locationLat = args["location_lat"] as? Double {
            event.locationLat = locationLat
        }
        if let locationLng = args["location_lng"] as? Double {
            event.locationLng = locationLng
        }
        if let appVersion = args["app_version"] as? String {
            event.appVersion = appVersion
        }
        if let versionName = args["version_name"] as? String {
            event.versionName = versionName
        }
        if let platform = args["platform"] as? String {
            event.platform = platform
        }
        if let osName = args["os_name"] as? String {
            event.osName = osName
        }
        if let osVersion = args["os_version"] as? String {
            event.osVersion = osVersion
        }
        if let deviceBrand = args["device_brand"] as? String {
            event.deviceBrand = deviceBrand
        }
        if let deviceManufacturer = args["device_manufacturer"] as? String {
            event.deviceManufacturer = deviceManufacturer
        }
        if let deviceModel = args["device_model"] as? String {
            event.deviceModel = deviceModel
        }
        if let carrier = args["carrier"] as? String {
            event.carrier = carrier
        }
        if let country = args["country"] as? String {
            event.country = country
        }
        if let region = args["region"] as? String {
            event.region = region
        }
        if let city = args["city"] as? String {
            event.city = city
        }
        if let dma = args["dma"] as? String {
            event.dma = dma
        }
        if let idfa = args["idfa"] as? String {
            event.idfa = idfa
        }
        if let idfv = args["idfv"] as? String {
            event.idfv = idfv
        }
        if let adid = args["adid"] as? String {
            event.adid = adid
        }
        if let language = args["language"] as? String {
            event.language = language
        }
        if let library = args["library"] as? String {
            event.library = library
        }
        if let ip = args["ip"] as? String {
            event.ip = ip
        }
        if let planMap = args["plan"] as? [String: Any] {
            event.plan = Plan(
                branch: planMap["branch"] as? String,
                source: planMap["source"] as? String,
                version: planMap["version"] as? String,
                versionId: planMap["versionId"] as? String
            )
        }
        if let ingestionMetadataMap = args["ingestion_metadata"] as? [String: Any] {
            event.ingestionMetadata = IngestionMetadata(
                sourceName: ingestionMetadataMap["sourceName"] as? String,
                sourceVersion: ingestionMetadataMap["sourceVersion"] as? String
            )
        }
        if let revenue = args["revenue"] as? Double {
            event.revenue = revenue
        }
        if let price = args["price"] as? Double {
            event.price = price
        }
        if let quantity = args["quantity"] as? Int {
            event.quantity = quantity
        }
        if let productId = args["product_id"] as? String {
            event.productId = productId
        }
        if let revenueType = args["revenue_type"] as? String {
            event.revenueType = revenueType
        }
        if let currency = args["currency"] as? String {
            event.currency = currency
        }
        if let extra = args["extra"] as? [String: Any] {
            event.extra = extra
        }
        if let partnerId = args["partner_id"] as? String {
            event.partnerId = partnerId
        }

        return event
    }

    enum AmplitudeFlutterPluginError: Error {
        case apiKeyNotFound
        case eventTypeNotFound
    }
}
