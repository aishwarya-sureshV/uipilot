import 'dart:convert';
import 'dart:js_interop';

import 'package:flutter/material.dart';

@JS('omniApi')
external JSPromise<JSString> _omniApi(JSString method, JSString path);
@JS('omniRelogin')
external void _omniRelogin();
@JS('omniUser')
external JSString _omniUser();
@JS('localStorage.getItem')
external JSString? _lsGet(JSString k);
@JS('localStorage.setItem')
external void _lsSet(JSString k, JSString v);

final navKey = GlobalKey<NavigatorState>();
bool _sessionDialogOpen = false;

/// Every API call goes through here. A 401 mid-journey raises the global
/// "Session Invalid" dialog; OK runs the full relogin bounce (back to this route).
Future<dynamic> api(String path, {String method = 'GET'}) async {
  try {
    final text = await _omniApi(method.toJS, path.toJS).toDart;
    return jsonDecode(text.toDart);
  } catch (e) {
    if (e.toString().contains('unauthorized')) {
      if (!_sessionDialogOpen && navKey.currentContext != null) {
        _sessionDialogOpen = true;
        showDialog(
          context: navKey.currentContext!,
          barrierDismissible: false,
          builder: (c) => AlertDialog(
            title: const Text('Session Invalid'),
            content: const Text('Your session has expired. Please sign in again.'),
            actions: [TextButton(onPressed: () => _omniRelogin(), child: const Text('OK'))],
          ),
        );
      }
    }
    rethrow;
  }
}

void main() => runApp(const Portal());

class Portal extends StatelessWidget {
  const Portal({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'Omni Portal',
        navigatorKey: navKey,
        theme: ThemeData(colorSchemeSeed: Colors.indigo),
        onGenerateRoute: (s) {
          final name = s.name ?? '/';
          final m = RegExp(r'^/orders/(ORD-\d{4})$').firstMatch(name);
          final Widget page = m != null
              ? OrderPage(id: m.group(1)!)
              : name == '/orders'
                  ? const OrdersPage()
                  : const HomePage();
          return MaterialPageRoute(settings: s, builder: (_) => page);
        },
      );
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});
  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  @override
  void initState() {
    super.initState();
    // A non-blocking promo dialog on first visit: the kind of interrupt a lane registers a handler for.
    if (_lsGet('seen_whats_new'.toJS) == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) => showDialog(
            context: context,
            builder: (c) => AlertDialog(
              title: const Text("What's new"),
              content: const Text('Orders can now be filtered by status.'),
              actions: [
                TextButton(
                    onPressed: () {
                      _lsSet('seen_whats_new'.toJS, '1'.toJS);
                      Navigator.pop(c);
                    },
                    child: const Text('Got it')),
              ],
            ),
          ));
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Omni Portal')),
        body: Center(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text('Welcome, ${_omniUser().toDart}', style: Theme.of(context).textTheme.headlineSmall),
            const SizedBox(height: 24),
            FilledButton(onPressed: () => Navigator.pushNamed(context, '/orders'), child: const Text('Orders')),
          ]),
        ),
      );
}

const statuses = ['All', 'Pending', 'Shipped', 'Delivered', 'Cancelled'];

class OrdersPage extends StatefulWidget {
  const OrdersPage({super.key});
  @override
  State<OrdersPage> createState() => _OrdersPageState();
}

class _OrdersPageState extends State<OrdersPage> {
  String status = 'All', q = '';
  int page = 1, pages = 1;
  List<dynamic>? rows;

  @override
  void initState() {
    super.initState();
    load();
  }

  Future<void> load() async {
    setState(() => rows = null);
    final r = await api('/api/orders?status=$status&page=$page&q=${Uri.encodeQueryComponent(q)}');
    if (!mounted) return;
    setState(() {
      rows = r['rows'];
      pages = r['pages'];
    });
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Orders')),
        body: Column(children: [
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(children: [SizedBox(
              width: 240,
              child: DropdownButtonFormField<String>(
                initialValue: status,
                decoration: const InputDecoration(labelText: 'Status'),
                items: [for (final s in statuses) DropdownMenuItem(value: s, child: Text(s))],
                onChanged: (v) {
                  status = v!;
                  page = 1;
                  load();
                },
              ),
            ),
            const SizedBox(width: 16),
            SizedBox(
              width: 240,
              child: TextField(
                decoration: const InputDecoration(labelText: 'Search orders'),
                onSubmitted: (v) {
                  q = v;
                  page = 1;
                  load();
                },
              ),
            ),
            ]),
          ),
          Expanded(
            child: rows == null
                ? const Center(child: CircularProgressIndicator())
                : ListView(children: [
                    for (final o in rows!)
                      ListTile(
                        title: Text(o['id']),
                        subtitle: Text('${o['customer']} · ${o['status']} · \$${o['total']}'),
                        onTap: () async {
                          await Navigator.pushNamed(context, '/orders/${o['id']}');
                          load();
                        },
                      ),
                  ]),
          ),
          Row(mainAxisAlignment: MainAxisAlignment.center, children: [
            IconButton(
                tooltip: 'Previous page',
                onPressed: page > 1 ? () { page--; load(); } : null,
                icon: const Icon(Icons.chevron_left)),
            Text('Page $page of $pages'),
            IconButton(
                tooltip: 'Next page',
                onPressed: page < pages ? () { page++; load(); } : null,
                icon: const Icon(Icons.chevron_right)),
          ]),
        ]),
      );
}

class OrderPage extends StatefulWidget {
  const OrderPage({super.key, required this.id});
  final String id;
  @override
  State<OrderPage> createState() => _OrderPageState();
}

class _OrderPageState extends State<OrderPage> {
  Map<String, dynamic>? o;

  @override
  void initState() {
    super.initState();
    api('/api/orders/${widget.id}').then((r) => mounted ? setState(() => o = r) : null);
  }

  Future<void> cancel() async {
    final yes = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Cancel order ${widget.id}?'),
        content: const Text('This cannot be undone.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Keep order')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Yes, cancel')),
        ],
      ),
    );
    if (yes != true) return;
    final r = await api('/api/orders/${widget.id}/cancel', method: 'POST');
    if (mounted) setState(() => o = r);
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: Text('Order ${widget.id}')),
        body: o == null
            ? const Center(child: CircularProgressIndicator())
            : Padding(
                padding: const EdgeInsets.all(24),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('Customer: ${o!['customer']}'),
                  Text('Status: ${o!['status']}'),
                  Text('Total: \$${o!['total']}'),
                  const SizedBox(height: 24),
                  FilledButton(
                    onPressed: o!['status'] == 'Cancelled' ? null : cancel,
                    child: const Text('Cancel order'),
                  ),
                ]),
              ),
      );
}
