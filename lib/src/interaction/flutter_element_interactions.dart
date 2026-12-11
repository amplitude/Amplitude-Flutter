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
      {required bool optOut, required bool localEnabled})
      : _optOut = optOut,
        _localEnabled = localEnabled {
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
  /// interactions off, so remote config can turn it on later. It listens for
  /// taps only while they're on: the local setting until remote config says
  /// otherwise.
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
      localEnabled: _capturesTaps(configuration.autocapture),
    );
  }

  /// Applies the `autocapture` block of the platform SDK's remote config to
  /// the capture for [instanceName]. A boolean `elementInteractions`
  /// overrides the local setting, either way: true turns taps on, even for
  /// an app that left them off, and false turns them off. Anything else
  /// changes nothing. Opting out still wins.
  static void applyRemoteConfig(
      String instanceName, Map<Object?, Object?> autocapture) {
    final enabled = autocapture['elementInteractions'];
    if (enabled is! bool) return;
    _registered[instanceName]?._setRemoteEnabled(enabled);
  }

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

  /// Whether the app's own configuration captures taps.
  final bool _localEnabled;

  /// What remote config last said about element interactions; null until it
  /// says something.
  bool? _remoteEnabled;

  /// Whether taps are on. Once remote config has said true or false, that
  /// wins over the local setting either way; until then, the local setting
  /// holds.
  bool get _enabled => _remoteEnabled ?? _localEnabled;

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

  void _setRemoteEnabled(bool enabled) {
    _remoteEnabled = enabled;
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
