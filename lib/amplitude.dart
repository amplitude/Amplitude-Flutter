import 'dart:async';

import 'package:flutter/foundation.dart'
    show TargetPlatform, defaultTargetPlatform, kIsWeb;
import 'package:flutter/services.dart';
import 'events/event_options.dart';
import 'events/identify_event.dart';
import 'events/identify.dart';
import 'events/revenue.dart';
import 'configuration.dart';
import 'events/base_event.dart';
import 'events/group_identify_event.dart';
import 'src/interaction/flutter_element_interactions.dart';
import 'src/interaction/observed_routes.dart';

class Amplitude {
  Configuration configuration;
  MethodChannel _channel = const MethodChannel('amplitude_flutter');

  /// The `key` the plugin sends with the `autocapture` block. The plugin maps
  /// it to its platform's remote config path, so Dart never sees the path.
  static const _autocaptureKey = 'autocapture';

  FlutterElementInteractions? _elementInteractions;

  /// Whether the platform SDK has completed initialization successfully.
  ///
  /// Remains pending during initialization and resolves to false if the platform
  /// reports an initialization error. Android waits for the native SDK's build,
  /// web waits for the Browser SDK's initialization promise and resolves to
  /// false after 10 seconds if it never settles (for example, when the SDK
  /// script is blocked), and iOS/macOS reply after the Swift SDK's constructor
  /// and initial setup complete.
  ///
  /// Analytics calls can be submitted while initialization is pending. Readiness
  /// does not establish that an event has been persisted or uploaded.
  ///
  /// ```
  /// var amplitude = Amplitude(Configuration(apiKey: 'apiKey'));
  /// // If care about init complete
  /// await amplitude.isBuilt;
  /// ```
  late Future<bool> isBuilt;

  /// Returns an Amplitude instance
  ///
  /// ```
  /// final amplitude = Amplitude(Configuration(apiKey: 'apiKey'));
  /// // If care about init complete
  /// await amplitude.isBuilt;
  /// ```
  Amplitude(this.configuration, [MethodChannel? methodChannel]) {
    _channel = methodChannel ?? _channel;
    isBuilt = _init();
    _elementInteractions = FlutterElementInteractions.register(
      configuration,
      isBuilt: isBuilt,
      track: track,
      routes: () => observedRoutes[this],
    );
    // AmplitudeNavigatorObserver keeps routes only for an instance that can
    // capture taps.
    if (_elementInteractions != null) observedRoutes[this] = ObservedRoutes();
  }

  /// Private method to initialize and return a `Future<bool>`
  Future<bool> _init() async {
    // Before init is sent, so the first config the platform forwards finds it.
    _listenToPlatform();
    try {
      // Each platform replies to init once its SDK is ready; analytics calls
      // made meanwhile are not delayed.
      await _channel.invokeMethod<void>('init', configuration.toMap());
      return true; // Initialization successful
    } catch (e) {
      print('Error initializing Amplitude: $e');
      return false; // Initialization failed
    }
  }

  /// Lets the native plugin forward the `autocapture` block of its remote
  /// config, which only the native SDK fetches. Only the iOS and Android
  /// plugins forward it; on web, the Browser SDK applies its own remote
  /// config.
  void _listenToPlatform() {
    if (kIsWeb ||
        (defaultTargetPlatform != TargetPlatform.iOS &&
            defaultTargetPlatform != TargetPlatform.android)) {
      return;
    }
    try {
      _channel.setMethodCallHandler(_handlePlatformCall);
    } catch (_) {
      // A background isolate can't receive platform calls. Init goes ahead;
      // remote config just doesn't reach this isolate.
    }
  }

  /// Handles calls from the native plugin. Static, because every instance
  /// shares the channel: the last one to install the handler handles calls
  /// for all of them.
  static Future<void> _handlePlatformCall(MethodCall call) async {
    switch (call.method) {
      case 'remoteConfig':
        _onRemoteConfig(call.arguments);
      default:
        throw MissingPluginException();
    }
  }

  /// Applies `{"instanceName": String, "key": String, "config": Map or
  /// null}`: the remote config the plugin forwards under one key. Other keys
  /// are ignored.
  ///
  /// A boolean `elementInteractions` in the `autocapture` block turns that
  /// instance's tap capture on or off, overriding its configuration either
  /// way. Anything else keeps the current state, including a null config
  /// (nothing at the path, or a failed fetch with nothing cached).
  static void _onRemoteConfig(Object? arguments) {
    if (arguments is! Map || arguments['key'] != _autocaptureKey) return;
    final instanceName = arguments['instanceName'];
    final config = arguments['config'];
    if (instanceName is! String || config is! Map) return;
    final elementInteractions = config['elementInteractions'];
    if (elementInteractions is bool) {
      FlutterElementInteractions.registered(instanceName)
          ?.setEnabled(elementInteractions);
    }
  }

  /// Tracks an event. Events are saved locally.
  ///
  /// Uploads are batched to occur every 30 events or every 30 seconds
  /// (whichever comes first), as well as on app close.
  ///
  /// ```
  /// amplitude.track(BaseEvent('Button Clicked'))
  /// ```
  Future<void> track(
    BaseEvent event, [
    EventOptions? options,
  ]) async {
    if (options != null) {
      event.mergeEventOptions(options);
    }

    return await _channel.invokeMethod('track',
        {'instanceName': configuration.instanceName, 'event': event.toMap()});
  }

  /// Updates user properties using operations provided via Identify API.
  ///
  /// Note that this will only affect only future events, and don't update historical events.
  ///
  /// To update user properties, first create an Identify object.
  ///
  /// Example: if you wanted to set a user's gender, increment their karma count by 1, you would do:
  /// ```
  /// final Identify identify = Identify()
  ///   ..set('gender','male')
  ///   ..add('karma', 1);
  /// amplitude.identify(identify);
  /// ```
  Future<void> identify(Identify identify, [EventOptions? options]) async {
    final event = IdentifyEvent();
    event.userProperties = identify.properties;

    if (options != null) {
      event.mergeEventOptions(options);
      if (options.userId != null) {
        // TODO(xinyi): make sure setUserId() is called on native platforms
        setUserId(options.userId!);
      }
      if (options.deviceId != null) {
        // TODO(xinyi): make sure setUserId() is called on native platforms
        setDeviceId(options.deviceId!);
      }
    }

    return await _channel.invokeMethod('identify',
        {'instanceName': configuration.instanceName, 'event': event.toMap()});
  }

  /// Updates the properties of particular groups.
  ///
  /// This feature is available in accounts with a Growth or Enterprise plan
  /// with the [Accounts add-on](https://help.amplitude.com/hc/en-us/articles/115001765532-Account-level-reporting-in-Amplitude).
  ///
  /// Note that this will only affect future events, and don't update historical events.
  ///
  /// Accepts a [groupType], a [groupName], an [identify] object that's applied to the group,
  /// and an optional [eventOptions]
  ///
  /// Example: if you wanted to set a key-value pair as a group property to the enterprise group with group type to be plan, you would do:
  /// ```
  /// final groupIdentifyEvent = Identify()
  ///   ..set('key1', 'value1');
  /// amplitude.groupIdentify('plan', 'enterprise', identify);
  /// ```
  Future<void> groupIdentify(
      String groupType, String groupName, Identify identify,
      [EventOptions? options]) async {
    final event = GroupIdentifyEvent();
    final group = <String, dynamic>{};
    group[groupType] = groupName;
    event.groups = group;
    event.groupProperties = identify.properties;
    if (options != null) {
      event.mergeEventOptions(options);
    }

    return await _channel.invokeMethod('groupIdentify',
        {'instanceName': configuration.instanceName, 'event': event.toMap()});
  }

  /// Adds a user to a group or groups. You need to specify a groupType and groupName(s).
  ///
  /// For example you can group people by their organization. In this case,
  /// groupType is 'orgId', and groupName would be the actual ID(s).
  /// groupName can be a string or an array of strings to indicate a user in multiple groups.
  ///
  /// ```
  /// amplitude.setGroup('orgId', '15');
  /// ```
  ///
  /// You can also call setGroup multiple times with different groupTypes to track
  /// multiple types of groups (up to 5 per app).
  /// Note: This will also set groupType: groupName as a user property.
  Future<void> setGroup(String groupType, dynamic groupName,
      [EventOptions? options]) async {
    if (groupName is! String && groupName is! List<String>) {
      // TODO(xinyi): log warn that groupName should be either a string or an array of string.
      return;
    }

    final identify = Identify().set(groupType, groupName);
    final event = IdentifyEvent()
      ..groups = {groupType: groupName}
      ..userProperties = identify.properties;

    if (options != null) {
      event.mergeEventOptions(options);
    }

    return await _channel.invokeMethod('setGroup',
        {'instanceName': configuration.instanceName, 'event': event.toMap()});
  }

  /// Tracks revenue generated by a user.
  ///
  /// Example:
  /// ```
  /// final revenue = Revenue()
  ///   ..price = 3.99
  ///   ..quantity = 3
  ///   ..productId = 'com.company.productId';
  /// amplitude.revenue(revenue);
  /// ```
  Future<void> revenue(Revenue revenue, [EventOptions? options]) async {
    if (!revenue.isValid()) {
      // TODO(xinyi): logger.warn('Invalid revenue object, missing required fields')
      return;
    }
    final event = revenue.toRevenueEvent();
    if (options != null) {
      event.mergeEventOptions(options);
    }

    return await _channel.invokeMethod('revenue',
        {'instanceName': configuration.instanceName, 'event': event.toMap()});
  }

  /// Get the current user Id.
  /// ```
  /// final userId = await amplitude.getUserId();
  /// ```
  Future<String?> getUserId() async {
    return await _channel.invokeMethod(
        'getUserId', {'instanceName': configuration.instanceName});
  }

  /// Set a custom user Id.
  ///
  /// If your app has its own login system that you want to track users with,
  /// you can set the userId.
  ///
  /// ```
  /// amplitude.setUserId('user Id');
  /// ```
  Future<void> setUserId(String? userId) async {
    Map<String, String?> properties = {};
    properties['setUserId'] = userId;

    return await _channel.invokeMethod('setUserId',
        {'instanceName': configuration.instanceName, 'properties': properties});
  }

  /// Get the current device ID.
  ///
  /// ```
  /// final deviceId = await amplitude.getDeviceId();
  /// ```
  Future<String?> getDeviceId() async {
    return await _channel.invokeMethod(
        'getDeviceId', {'instanceName': configuration.instanceName});
  }

  /// Sets a custom device ID.
  ///
  /// Make sure the value is sufficiently unique. Amplitude recommends using a UUID.
  ///
  /// ```
  /// amplitude.setDeviceId('device Id');
  /// ```
  Future<void> setDeviceId(String? deviceId) async {
    Map<String, String?> properties = {};
    properties['setDeviceId'] = deviceId;

    return await _channel.invokeMethod('setDeviceId',
        {'instanceName': configuration.instanceName, 'properties': properties});
  }

  /// Get the current session ID.
  ///
  /// ```
  /// final sessionId = await amplitude.getSessionId();
  /// ```
  Future<int?> getSessionId() async {
    return await _channel.invokeMethod(
        'getSessionId', {'instanceName': configuration.instanceName});
  }

  /// Disables tracking.
  ///
  /// Set setOptOut to true to disable logging for a specific user.
  /// Set setOptOut to false to re-enable logging.
  ///
  /// Also updates [Configuration.optOut], as the iOS and Android SDKs'
  /// optOut setters update their configuration.
  Future<void> setOptOut(bool enabled) async {
    configuration.optOut = enabled;
    _elementInteractions?.setOptOut(enabled);
    Map<String, bool> properties = {};
    properties['setOptOut'] = enabled;

    return await _channel.invokeMethod('setOptOut',
        {'instanceName': configuration.instanceName, 'properties': properties});
  }

  /// Resets userId to 'null' and deviceId to a random UUID.
  ///
  /// Note different devices on different platforms should have different device Ids.
  Future<void> reset() async {
    return await _channel
        .invokeMethod('reset', {'instanceName': configuration.instanceName});
  }

  /// Flush events in storage.
  Future<void> flush() async {
    return await _channel
        .invokeMethod('flush', {'instanceName': configuration.instanceName});
  }
}
