package com.amplitude.amplitude_flutter

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.RestrictTo
import com.amplitude.android.Amplitude
import com.amplitude.android.AutocaptureOption
import com.amplitude.android.Configuration
import com.amplitude.android.ConfigurationBuilder
import com.amplitude.android.TrackingOptions
import com.amplitude.android.events.IngestionMetadata
import com.amplitude.android.events.Plan
import com.amplitude.common.Logger
import com.amplitude.core.RestrictedAmplitudeFeature
import com.amplitude.core.events.BaseEvent
import com.amplitude.core.remoteconfig.ConfigMap
import com.amplitude.core.remoteconfig.RemoteConfigClient
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.MethodChannel.MethodCallHandler
import io.flutter.plugin.common.MethodChannel.Result
import android.content.pm.PackageManager
import com.amplitude.android.utilities.DefaultEventUtils
import io.flutter.embedding.engine.plugins.activity.ActivityAware
import io.flutter.embedding.engine.plugins.activity.ActivityPluginBinding
import java.lang.ref.WeakReference

// Global variable to store the plugin instance for the duration of the app's lifecycle
// This is used to access the plugin instance from a native context in other Amplitude SDKs.
private var pluginInstance: AmplitudeFlutterPlugin? = null

class AmplitudeFlutterPlugin : FlutterPlugin, MethodCallHandler, ActivityAware {
    private var instances: Map<String, Amplitude> = mutableMapOf()
    private var activity: WeakReference<Activity?> = WeakReference(null)
    lateinit var ctxt: Context
    private var appOpenedTracked = false

    private lateinit var channel: MethodChannel

    /**
     * Each instance's remote config callback. The remote config client holds
     * callbacks weakly and has no unsubscribe, so this map keeps them alive,
     * and removing one is how it's unsubscribed.
     */
    @OptIn(RestrictedAmplitudeFeature::class)
    private val remoteConfigCallbacks = mutableMapOf<String, RemoteConfigClient.RemoteConfigCallback>()

    private val mainHandler = Handler(Looper.getMainLooper())

    companion object {
        private const val methodChannelName = "amplitude_flutter"
        private const val initializationErrorCode = "amplitude_init_failed"

        /**
         * The remote config Dart follows: the key the message to Dart carries,
         * and the path the plugin subscribes to, the one native Android
         * autocapture follows. Dart only knows the key.
         */
        private const val autocaptureRemoteConfigKey = "autocapture"
        private const val autocaptureRemoteConfigPath = "analyticsSDK.androidSDK.autocapture"

        /**
         * Returns an Amplitude instance by its instance name.
         * This method is intended to be used by other Amplitude SDKs to be able to
         * access the underlying Amplitude instance from a native context.
         *
         * @param id The instance name of the Amplitude instance.
         * @return The Amplitude instance or null if not found.
         */
        @RestrictTo(RestrictTo.Scope.LIBRARY_GROUP_PREFIX)
        @JvmStatic
        fun getAmplitudeInstanceById(id: String): Amplitude? {
            return pluginInstance?.instances?.get(id)
        }
    }

    override fun onAttachedToActivity(binding: ActivityPluginBinding) {
        activity = WeakReference(binding.activity)
    }

    override fun onDetachedFromActivityForConfigChanges() {
        activity = WeakReference(null)
    }

    override fun onReattachedToActivityForConfigChanges(binding: ActivityPluginBinding) {
        activity = WeakReference(binding.activity)
    }

    override fun onDetachedFromActivity() {
        activity = WeakReference(null)
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        ctxt = binding.applicationContext
        channel = MethodChannel(binding.binaryMessenger, methodChannelName)
        channel.setMethodCallHandler(this)
        pluginInstance = this
    }

    @OptIn(RestrictedAmplitudeFeature::class)
    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        channel.setMethodCallHandler(null)
        remoteConfigCallbacks.clear()
        pluginInstance = null
    }

    /**
     * Forwards the `autocapture` block of the native SDK's remote config to
     * Dart, which captures taps and can't read remote config itself, unless
     * the instance turned off autocapture remote config. Drops any earlier
     * callback for the same instance name either way.
     *
     * The callback runs on one of the SDK's worker threads; Flutter's channel
     * must be used on the main thread. A dropped callback can still be called
     * until it's garbage collected, so a callback that is no longer the
     * current one for its instance name is ignored.
     */
    @OptIn(RestrictedAmplitudeFeature::class)
    private fun forwardAutocaptureRemoteConfig(amplitude: Amplitude) {
        val name = amplitude.configuration.instanceName
        remoteConfigCallbacks.remove(name)
        if (!(amplitude.configuration as Configuration).enableAutocaptureRemoteConfig) {
            return
        }
        // An object, not a lambda, so the callback can check that it's still current.
        val callback = object : RemoteConfigClient.RemoteConfigCallback {
            override fun onUpdate(config: ConfigMap?, source: RemoteConfigClient.Source, timestamp: Long?) {
                mainHandler.post {
                    if (remoteConfigCallbacks[name] !== this) {
                        return@post
                    }
                    instances[name]?.logger?.debug(
                        "Forwarding remote config for $autocaptureRemoteConfigPath ($source): $config"
                    )
                    channel.invokeMethod(
                        "remoteConfig",
                        mapOf(
                            "instanceName" to name,
                            "key" to autocaptureRemoteConfigKey,
                            "config" to config
                        )
                    )
                }
            }
        }
        remoteConfigCallbacks[name] = callback
        amplitude.remoteConfigClient.subscribe(
            RemoteConfigClient.Key.Custom(autocaptureRemoteConfigPath),
            RemoteConfigClient.DeliveryMode.All,
            callback
        )
    }

    override fun onMethodCall(call: MethodCall, result: Result) {
        if (call.method == "init") {
            val configuration = getConfiguration(call)
            val amplitude = Amplitude(configuration)
            instances += mapOf(configuration.instanceName to amplitude)
            forwardAutocaptureRemoteConfig(amplitude)

            // Set library
            amplitude.add(
                FlutterLibraryPlugin(
                    call.argument<String>("library") ?: "amplitude-flutter/unknown"
                )
            )

            call.argument<String>("logLevel")?.let {
                if (it == "log") {
                    amplitude.logger.logMode = Logger.LogMode.INFO
                } else {
                    amplitude.logger.logMode = Logger.LogMode.valueOf(it.uppercase())
                }
            }
            amplitude.logger.debug("Amplitude has been successfully initialized.")

            trackAppLifecycleAndDeepLinkEvents(
                amplitude,
                AutocaptureOption.APP_LIFECYCLES in configuration.autocapture,
                AutocaptureOption.DEEP_LINKS in configuration.autocapture
            )

            // The instance is registered, so analytics calls proceed while the
            // reply, which backs the Dart isBuilt future, waits for the build.
            amplitude.isBuilt.invokeOnCompletion { exception ->
                mainHandler.post {
                    if (exception == null) {
                        result.success("init called..")
                    } else {
                        amplitude.logger.warn("Amplitude build did not complete: ${exception.message}")
                        result.error(
                            initializationErrorCode,
                            "Amplitude initialization failed.",
                            exception.toString()
                        )
                    }
                }
            }
            return
        }

        val instanceName = call.argument<String>("instanceName") ?: "\$default_instance"
        val amplitude = instances[instanceName] ?: throw IllegalArgumentException("Amplitude instance $instanceName not found")

        when (call.method) {
            "track", "identify", "groupIdentify", "setGroup", "revenue" -> {
                val event = getEvent(call)
                amplitude.track(event)
                amplitude.logger.debug("Track ${call.method} event: ${call.arguments}")

                result.success("${call.method} called..")
            }

            "getUserId" -> {
                val userId = amplitude.getUserId()
                amplitude.logger.debug("Get userId: $userId")

                result.success(userId)
            }

            "setUserId" -> {
                val userId = call.argument<Map<String, String?>>("properties")!!["setUserId"]
                amplitude.setUserId(userId)
                amplitude.logger.debug("Set userId to ${call.arguments}")

                result.success("setUserId called..")
            }

            "getDeviceId" -> {
                // The native SDK assigns the device ID on a background coroutine
                // (amplitude.isBuilt). Reading getDeviceId() before that completes
                // returns null, so wait for the build to finish before replying.
                // getDeviceId() is nullable by contract, so a failed build resolves
                // to null rather than surfacing a PlatformException to Dart callers.
                amplitude.isBuilt.invokeOnCompletion { exception ->
                    mainHandler.post {
                        if (exception != null) {
                            amplitude.logger.warn("getDeviceId: Amplitude build did not complete: ${exception.message}")
                            result.success(null)
                        } else {
                            val deviceId = amplitude.getDeviceId()
                            amplitude.logger.debug("Get deviceId: $deviceId")
                            result.success(deviceId)
                        }
                    }
                }
            }

            "setDeviceId" -> {
                val deviceId = call.argument<Map<String, String>>("properties")!!["setDeviceId"]
                deviceId?.let { amplitude.setDeviceId(it) }
                amplitude.logger.debug("Set deviceId to ${call.arguments}")

                result.success("setDeviceId called..")
            }

            "getSessionId" -> {
                // Like the device ID, the session ID is restored from storage on
                // the native build coroutine (amplitude.isBuilt): before it
                // completes, amplitude.sessionId returns the -1 sentinel. Wait for
                // the build so callers get the restored session ID rather than -1.
                // (On a brand-new install the value may still be -1 until the first
                // session starts, which is expected.)
                amplitude.isBuilt.invokeOnCompletion { exception ->
                    mainHandler.post {
                        if (exception != null) {
                            amplitude.logger.warn("getSessionId: Amplitude build did not complete: ${exception.message}")
                            result.success(null)
                        } else {
                            val sessionId = amplitude.sessionId
                            amplitude.logger.debug("Get sessionId: $sessionId")
                            result.success(sessionId)
                        }
                    }
                }
            }

            "setOptOut" -> {
                val enabled = call.argument<Map<String, Boolean>>("properties")?.get("setOptOut")
                if (enabled != null) {
                    amplitude.optOut = enabled
                    amplitude.logger.debug("Set optOut to $enabled")
                } else {
                    amplitude.logger.warn("setOptOut type casting to Bool failed.")
                    return
                }

                result.success("setOptOut called..")
            }

            "reset" -> {
                amplitude.reset()
                amplitude.logger.debug("Reset userId and deviceId.")

                result.success("reset called..")
            }

            "flush" -> {
                amplitude.flush()
                amplitude.logger.debug("Flush events.")

                result.success("flush called..")
            }

            else -> {
                amplitude.logger.debug("Method ${call.method} is not recognized.")

                result.notImplemented()
            }
        }
    }

    private fun trackAppLifecycleAndDeepLinkEvents(amplitude: Amplitude, appLifecycles: Boolean, deepLinks: Boolean) {
        amplitude.isBuilt.invokeOnCompletion { exception ->
            if (exception != null) {
                println("isBuilt computation failed with exception: $exception")
            } else {
                val utils = DefaultEventUtils(amplitude)

                if (appLifecycles && !appOpenedTracked) {
                    // Manually trigger Application Opened since automatic tracking doesn't work reliably in Flutter for cold starts
                    // Warm starts are tracked automatically by the SDK
                    activity.get()?.let { currentActivity ->
                        val packageManager = currentActivity.packageManager
                        val packageInfo = packageManager.getPackageInfo(currentActivity.packageName, 0)
                        utils.trackAppOpenedEvent(packageInfo, true)
                        appOpenedTracked = true
                    }
                }

                if (deepLinks) {
                    activity.get()?.let { utils.trackDeepLinkOpenedEvent(it) }
                }
            }
        }
    }

    private fun getConfiguration(call: MethodCall): Configuration {
        val builder = ConfigurationBuilder(call.argument<String>("apiKey")!!, context = ctxt)
        call.argument<Int>("flushQueueSize")?.let { builder.flushQueueSize = it }
        call.argument<Int>("flushIntervalMillis")?.let { builder.flushIntervalMillis = it }
        call.argument<String>("instanceName")?.let { builder.instanceName = it }
        call.argument<Boolean>("optOut")?.let { builder.optOut = it }
        call.argument<Int>("minIdLength")?.let { builder.minIdLength = it }
        call.argument<String>("partnerId")?.let { builder.partnerId = it }
        call.argument<Int>("flushMaxRetries")?.let { builder.flushMaxRetries = it }
        call.argument<Boolean>("useBatch")?.let { builder.useBatch = it }
        call.argument<String>("serverZone")
            ?.let { builder.serverZone = com.amplitude.core.ServerZone.valueOf(it.uppercase()) }
        call.argument<String>("serverUrl")?.let { builder.serverUrl = it }
        call.argument<Number>("minTimeBetweenSessionsMillis")
            ?.let { builder.minTimeBetweenSessionsMillis = it.toLong() }
        // The Dart Configuration constructor resolves the effective autocapture
        // value: a map for AutocaptureOptions/AutocaptureEnabled (derived from
        // defaultTracking when not set explicitly), or `false` for
        // AutocaptureDisabled. Translate either shape into an AutocaptureOption
        // set; if neither is present (e.g. a direct channel caller), leave the
        // native SDK defaults in place.
        when (val autocaptureArg = call.argument<Any>("autocapture")) {
            false -> builder.autocapture = emptySet()
            is Map<*, *> -> builder.autocapture = buildSet {
                if (autocaptureArg["sessions"] == true) add(AutocaptureOption.SESSIONS)
                if (autocaptureArg["appLifecycles"] == true) add(AutocaptureOption.APP_LIFECYCLES)
                if (autocaptureArg["deepLinks"] == true) add(AutocaptureOption.DEEP_LINKS)
            }
        }
        call.argument<Map<String, Any>>("trackingOptions")?.let { map ->
            builder.trackingOptions = convertMapToTrackingOptions(map)
        }
        call.argument<Boolean>("enableCoppaControl")?.let { builder.enableCoppaControl = it }
        call.argument<Boolean>("enableAutocaptureRemoteConfig")
            ?.let { builder.enableAutocaptureRemoteConfig = it }
        call.argument<Boolean>("flushEventsOnClose")?.let { builder.flushEventsOnClose = it }
        call.argument<Number>("identifyBatchIntervalMillis")
            ?.let { builder.identifyBatchIntervalMillis = it.toLong() }
        call.argument<Boolean>("migrateLegacyData")?.let { builder.migrateLegacyData = it }
        call.argument<Boolean>("locationListening")?.let { builder.locationListening = it }
        call.argument<Boolean>("useAdvertisingIdForDeviceId")
            ?.let { builder.useAdvertisingIdForDeviceId = it }
        call.argument<Boolean>("useAppSetIdForDeviceId")?.let { builder.useAppSetIdForDeviceId = it }
        call.argument<String>("deviceId")?.let { builder.deviceId = it }

        return builder.build()
    }

    private fun convertMapToTrackingOptions(map: Map<String, Any>): TrackingOptions {
        val trackingOptions = TrackingOptions()

        (map["ipAddress"] as? Boolean)?.let { if (!it) trackingOptions.disableIpAddress() }
        (map["language"] as? Boolean)?.let { if (!it) trackingOptions.disableLanguage() }
        (map["platform"] as? Boolean)?.let { if (!it) trackingOptions.disablePlatform() }
        (map["region"] as? Boolean)?.let { if (!it) trackingOptions.disableRegion() }
        (map["dma"] as? Boolean)?.let { if (!it) trackingOptions.disableDma() }
        (map["country"] as? Boolean)?.let { if (!it) trackingOptions.disableCountry() }
        (map["city"] as? Boolean)?.let { if (!it) trackingOptions.disableCity() }
        (map["carrier"] as? Boolean)?.let { if (!it) trackingOptions.disableCarrier() }
        (map["deviceModel"] as? Boolean)?.let { if (!it) trackingOptions.disableDeviceModel() }
        (map["deviceManufacturer"] as? Boolean)?.let { if (!it) trackingOptions.disableDeviceManufacturer() }
        (map["osVersion"] as? Boolean)?.let { if (!it) trackingOptions.disableOsVersion() }
        (map["osName"] as? Boolean)?.let { if (!it) trackingOptions.disableOsName() }
        (map["versionName"] as? Boolean)?.let { if (!it) trackingOptions.disableVersionName() }
        (map["adid"] as? Boolean)?.let { if (!it) trackingOptions.disableAdid() }
        (map["appSetId"] as? Boolean)?.let { if (!it) trackingOptions.disableAppSetId() }
        (map["deviceBrand"] as? Boolean)?.let { if (!it) trackingOptions.disableDeviceBrand() }
        (map["latLng"] as? Boolean)?.let { if (!it) trackingOptions.disableLatLng() }
        (map["apiLevel"] as? Boolean)?.let { if (!it) trackingOptions.disableApiLevel() }

        return trackingOptions
    }

    /**
     * Converts a [MethodCall] to a [BaseEvent] assuming arguments is a Map.
     *
     * @param call The [MethodCall] containing the event's data as arguments.
     * @return A [BaseEvent] populated with properties extracted from the [MethodCall].
     * @throws IllegalArgumentException If mandatory field `event_type` is missing.
     *
     * Example usage:
     * val event = getEventFromMap(methodCall)
     *
     * Note:
     * - The function only sets the class property of the BaseEvent instance if it's explicitly set.
     *   Otherwise, it will take the default value of BaseEvent constructor
     */
    private fun getEvent(call: MethodCall): BaseEvent {
        val args = call.argument<Map<String, Any>>("event")!!
        val event = BaseEvent()
        event.eventType = args["event_type"] as String
        (args["event_properties"] as? Map<String, Any>)?.let {
            event.eventProperties = it.toMutableMap()
        }
        (args["user_properties"] as? Map<String, Any>)?.let {
            event.userProperties = it.toMutableMap()
        }
        (args["groups"] as? Map<String, Any>)?.let {
            event.groups = it.toMutableMap()
        }
        (args["group_properties"] as? Map<String, Any>)?.let {
            event.groupProperties = it.toMutableMap()
        }
        (args["user_id"] as? String)?.let { event.userId = it }
        (args["device_id"] as? String)?.let { event.deviceId = it }
        // Flutter encodes Dart integers as Int or Long depending on their size.
        (args["timestamp"] as? Number)?.let { event.timestamp = it.toLong() }
        (args["event_id"] as? Number)?.let { event.eventId = it.toLong() }
        (args["session_id"] as? Number)?.let { event.sessionId = it.toLong() }
        (args["insert_id"] as? String)?.let { event.insertId = it }
        (args["location_lat"] as? Double)?.let { event.locationLat = it }
        (args["location_lng"] as? Double)?.let { event.locationLng = it }
        (args["app_version"] as? String)?.let { event.appVersion = it }
        (args["version_name"] as? String)?.let { event.versionName = it }
        (args["platform"] as? String)?.let { event.platform = it }
        (args["os_name"] as? String)?.let { event.osName = it }
        (args["os_version"] as? String)?.let { event.osVersion = it }
        (args["device_brand"] as? String)?.let { event.deviceBrand = it }
        (args["device_manufacturer"] as? String)?.let { event.deviceManufacturer = it }
        (args["device_model"] as? String)?.let { event.deviceModel = it }
        (args["carrier"] as? String)?.let { event.carrier = it }
        (args["country"] as? String)?.let { event.country = it }
        (args["region"] as? String)?.let { event.region = it }
        (args["city"] as? String)?.let { event.city = it }
        (args["dma"] as? String)?.let { event.dma = it }
        (args["idfa"] as? String)?.let { event.idfa = it }
        (args["idfv"] as? String)?.let { event.idfv = it }
        (args["adid"] as? String)?.let { event.adid = it }
        (args["app_set_id"] as? String)?.let { event.appSetId = it }
        (args["android_id"] as? String)?.let { event.androidId = it }
        (args["language"] as? String)?.let { event.language = it }
        (args["library"] as? String)?.let { event.library = it }
        (args["ip"] as? String)?.let { event.ip = it }
        (args["plan"] as? Map<String, Any>)?.let {
            event.plan = Plan(
                it["branch"] as? String,
                it["source"] as? String,
                it["version"] as? String,
                it["versionId"] as? String
            )
        }
        (args["ingestion_metadata"] as? Map<String, Any>)?.let {
            event.ingestionMetadata = IngestionMetadata(
                it["sourceName"] as? String,
                it["sourceVersion"] as? String
            )
        }
        (args["revenue"] as? Double)?.let { event.revenue = it }
        (args["price"] as? Double)?.let { event.price = it }
        (args["quantity"] as? Int)?.let { event.quantity = it }
        (args["product_id"] as? String)?.let { event.productId = it }
        (args["revenue_type"] as? String)?.let { event.revenueType = it }
        (args["currency"] as? String)?.let { event.currency = it }
        (args["extra"] as? Map<String, Any>)?.let {
            event.extra = it
        }
        (args["partner_id"] as? String)?.let { event.partnerId = it }

        return event
    }
}
