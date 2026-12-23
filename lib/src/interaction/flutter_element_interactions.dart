import 'dart:async';

import 'package:flutter/foundation.dart';

import '../../autocapture/autocapture.dart';
import '../../autocapture/element_interactions.dart';
import '../../configuration.dart';
import '../../events/base_event.dart';
import '../../experimental.dart';
import 'element_interaction_event.dart';
import 'element_interaction_event_data.dart';
import 'pointer_observer.dart';
import 'interaction_target.dart';
import 'observed_routes.dart';

/// Sends an `[Amplitude] Element Interacted` event for each tap on a control,
/// for one Amplitude instance, on iOS and Android.
///
/// Everything here runs on the UI thread: the event data is read inside the
/// tap listener at release, and the event is sent from there.
class FlutterElementInteractions {
  FlutterElementInteractions._(Future<bool> isBuilt, this._track, this._routes,
      {required bool optOut, required bool enabled})
      : _optOut = optOut,
        _enabled = enabled {
    isBuilt.then((built) {
      _ready = built;
      _update();
    }, onError: (Object _) {});
  }

  /// The capture for each instance name. The platform SDKs address
  /// instances by name, so a new instance with a name already in use
  /// replaces the old one's capture instead of counting every tap twice.
  static final _registered = <String, FlutterElementInteractions>{};

  /// Sets up tap capture for an instance with [configuration], replacing any
  /// capture for its name. Returns null on web, and unless the app opted in
  /// with [AmplitudeExperimental.mobileElementInteractions].
  ///
  /// The capture is set up even when [configuration] leaves element
  /// interactions off, so [setEnabled] can turn it on later. It listens for
  /// taps only while enabled, which starts as [configuration] says.
  static FlutterElementInteractions? register(
    Configuration configuration, {
    required Future<bool> isBuilt,
    required Future<void> Function(BaseEvent) track,
    required ObservedRoutes? Function() routes,
  }) {
    final name = configuration.instanceName;
    _registered.remove(name)?.unregister();
    if (kIsWeb || !AmplitudeExperimental.mobileElementInteractions) {
      return null;
    }
    return _registered[name] = FlutterElementInteractions._(
      isBuilt,
      track,
      routes,
      optOut: configuration.optOut,
      enabled: _capturesTaps(configuration.autocapture),
    );
  }

  /// The capture for [instanceName], if one is registered: the latest one
  /// for that name.
  static FlutterElementInteractions? registered(String instanceName) =>
      _registered[instanceName];

  /// Whether the local configuration captures taps. Any element interaction
  /// setting but disabled does: CSS fields only apply to web, and an app
  /// tuning them shouldn't silently lose mobile capture.
  static bool _capturesTaps(Autocapture autocapture) => switch (autocapture) {
        AutocaptureEnabled() => true,
        AutocaptureDisabled() => false,
        AutocaptureOptions(:final elementInteractions) =>
          elementInteractions is! ElementInteractionsDisabled,
      };

  final Future<void> Function(BaseEvent) _track;

  /// The routes this instance's `AmplitudeNavigatorObserver`s have seen.
  /// Empty when the app installed none.
  final ObservedRoutes? Function() _routes;

  bool _hinted = false;

  /// Stops the tap listener; null while not listening.
  VoidCallback? _unsubscribe;

  /// Taps are captured only once the platform SDK has finished init, as on
  /// Android. After a failed init, an iOS event would reach an older
  /// instance with the same name.
  bool _ready = false;

  bool _optOut;

  /// Whether taps are captured. Starts as the configuration says; opting
  /// out still wins.
  bool _enabled;

  /// Set once replaced or stopped for good; opting back in must not restart
  /// it, or a tap would count once for each capture with this name.
  bool _unregistered = false;

  void _update() {
    if (_ready && !_optOut && !_unregistered && _enabled) {
      _unsubscribe ??= PointerObserver.instance.subscribe(_onTap);
    } else {
      _unsubscribe?.call();
      _unsubscribe = null;
    }
  }

  /// Stops capturing taps for good.
  void unregister() {
    _unregistered = true;
    _update();
  }

  void setOptOut(bool optOut) {
    _optOut = optOut;
    _update();
  }

  /// Turns tap capture on or off, whatever the configuration said.
  void setEnabled(bool enabled) {
    _enabled = enabled;
    _update();
  }

  void _onTap(InteractionTarget target) {
    // A disabled control runs no action, and iOS and web send nothing for
    // it.
    if (!target.enabled) return;
    final event = ElementInteractionEvent(
      ElementInteractionEventData.from(target, routes: _routesOrHint()),
      timestamp: DateTime.now().millisecondsSinceEpoch,
    );
    unawaited(_send(event));
  }

  ObservedRoutes? _routesOrHint() {
    final routes = _routes();
    assert(() {
      if ((routes == null || routes.isEmpty) && !_hinted) {
        _hinted = true;
        debugPrint('Amplitude element interactions: add '
            'AmplitudeNavigatorObserver to your navigator for taps to carry '
            'a Screen Name and a Hierarchy that ends at the page.');
      }
      return true;
    }());
    return routes;
  }

  /// Calls `track` before any `await`, so the tap is credited to whoever is
  /// identified when this listener runs: usually after the control's own
  /// callback, but before it inside a scrollable (see [PointerObserver]).
  Future<void> _send(ElementInteractionEvent event) async {
    try {
      await _track(event);
    } catch (error, stack) {
      assert(() {
        debugPrint('Amplitude element interactions: $error\n$stack');
        return true;
      }());
    }
  }
}
